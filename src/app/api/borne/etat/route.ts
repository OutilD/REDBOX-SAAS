import { q1, transaction, type PgClient } from "@/db";
import { parJeton, RYTHME_CALME, RYTHME_VIF, sqlCanalServi } from "@/lib/borne";
import { spireValide } from "@/lib/machine";
import { evaluerLeCompte, signaler, type Evenement } from "@/lib/notifications";
import { confirmerMisesAJour } from "@/lib/ordres";
import { A_REGARDER, STATUTS, baseMigree, rabattu, statutRecu } from "@/lib/ventes";
import { SILENCE_MS, veillerSiLeMoment } from "@/lib/veille";
import { apres } from "@/lib/apres";
import { tempsReelDeBorne } from "@/lib/temps-reel";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Ce que la borne propose quand le compte n'a encore aucun catalogue. */
type CatalogueLocal = {
  categories?: { nom: string; ordre?: number }[];
  produits?: { sku: string; nom: string; categorie?: string | null;
               prix_centimes?: number; age_min?: number; capteur_fiable?: boolean }[];
  planogramme?: { lane: number; rangee?: number; colonne?: number;
                  sku?: string | null; capacite?: number; seuil_bas?: number;
                  quantite?: number }[];
};

type Releve = {
  version?: string;
  maintenance_pin?: string;
  catalogue_version?: string;
  sante?: unknown;
  catalogue_local?: CatalogueLocal;
  canaux?: { lane: number; sku?: string | null; quantite: number; capacite?: number }[];
  ventes?: { commande_id: string; article?: number | null; lane?: number | null;
             sku?: string | null; prix_centimes: number; statut: string; faite_le: string }[];
  transferts_appliques?: number[];
  corrections_appliquees?: number[];
  /** Les ordres de la console que la machine a executes, avec leur issue. */
  ordres_executes?: { id?: unknown; ok?: unknown; detail?: unknown }[];
};

const CONNUS = new Set(STATUTS);

/**
 * POST /api/borne/etat   (Bearer jeton)
 *
 * Le releve periodique. Quatre regles le gouvernent :
 *
 *  1. LA BORNE A RAISON sur les quantites. On recopie ses compteurs, on n'ecrase
 *     jamais les siens avec les notres.
 *  2. LA REMONTEE EST REJOUABLE. Une machine qui a perdu le reseau renvoie son
 *     lot entier ; la cle (borne, commande, canal, rang) absorbe les doublons, et le
 *     mouvement de vente est rattache a la vente pour ne jamais compter deux fois.
 *  3. UN TRANSFERT N'EST CONFIRME QUE PAR LA MACHINE. Tant qu'elle ne l'a pas
 *     acquitte, la marchandise est « en route » et reste visible.
 *  4. TOUT OU RIEN. Une seule transaction : un releve a moitie enregistre ferait
 *     mentir le stock sans que personne puisse dire ou.
 */
export async function POST(req: Request) {
  const borne = await parJeton(req.headers);
  if (!borne) return Response.json({ erreur: "jeton invalide" }, { status: 401 });

  let r: Releve;
  try { r = await req.json(); }
  catch { return Response.json({ erreur: "corps illisible" }, { status: 400 }); }

  // Ce que ce releve apporte de neuf, pour prevenir les telephones une fois
  // la transaction passee — jamais avant : on ne signale pas ce qui pourrait
  // etre annule, et on ne fait pas attendre la machine.
  const evenements: Evenement[] = [];
  const nouvelles: { nom: string | null; prix_c: number; lane: number | null; statut: string }[] = [];
  const videes: { lane: number; nom: string | null; ailleurs: number }[] = [];

  const bilan = await transaction(async (c) => {
    // Ce qu'elle etait AVANT ce releve — depuis quand elle se taisait, dans
    // quelle version elle tournait —, lu et remplace d'un meme geste, sous
    // verrou : deux releves simultanes ne peuvent pas annoncer deux retours.
    const avant = (await c.query<{ vue_avant: Date | null; version_avant: string | null; sante_avant: { paiement?: unknown } | null }>(
      `WITH avant AS (SELECT id, vue_le, version, sante FROM borne WHERE id = $3 FOR UPDATE)
       UPDATE borne b SET vue_le = now(), version = COALESCE($1, b.version),
              catalogue_version = COALESCE($4, b.catalogue_version),
              -- Un releve sans sante (synchro manuelle depuis la maintenance)
              -- ne l'efface pas : il n'en dit simplement rien.
              sante = COALESCE($2, b.sante),
              maintenance_vu = COALESCE($5, b.maintenance_vu)
         FROM avant WHERE b.id = avant.id
       RETURNING avant.vue_le AS vue_avant, avant.version AS version_avant, avant.sante AS sante_avant`,
      [r.version ?? null, r.sante ? JSON.stringify(r.sante) : null, borne.id,
       r.catalogue_version ?? null, r.maintenance_pin ?? null])).rows[0];

    // ELLE REPARLE APRES UN SILENCE. Courant revenu, reseau retabli : c'est son
    // premier releve qui le dit, avec la duree de l'absence — le meme seuil
    // que la ronde qui a annonce qu'elle se taisait.
    if (avant?.vue_avant) {
      const absence = Date.now() - new Date(avant.vue_avant).getTime();
      if (absence >= SILENCE_MS) evenements.push({ genre: "retour", minutes: absence / 60_000 });
    }
    // SON TERMINAL DE PAIEMENT vient de tomber, ou de revenir. La machine
    // parle toujours — sans ce signal, la console la croirait en pleine forme.
    const paiementDe = (s: unknown) => (s && typeof s === "object" ? (s as { paiement?: unknown }).paiement : undefined);
    const paiementAvant = paiementDe(avant?.sante_avant), paiementApres = paiementDe(r.sante);
    if (paiementAvant === "pret" && paiementApres === "indisponible") evenements.push({ genre: "paiement", ok: false });
    if (paiementAvant === "indisponible" && paiementApres === "pret") evenements.push({ genre: "paiement", ok: true });
    // (Sans sante dans ce releve, `paiementApres` est indefini : rien ne part.)
    // Son application a change : on l'ecrit dans son salon, sans faire vibrer.
    if (r.version && avant?.version_avant && r.version !== avant.version_avant) {
      evenements.push({ genre: "version", avant: avant.version_avant, apres: r.version });
    }
    // Une mise a jour demandee depuis la console reussit sans que la borne le
    // dise : Android a remplace son processus. C'est sa version qui l'atteste,
    // au premier releve ou elle change.
    // Seulement une version lisible : la requete compare « majeure.mineure » en
    // entiers, et une chaine fantaisiste ferait echouer tout le releve.
    if (typeof r.version === "string" && /^\d+\.\d+/.test(r.version)
        && r.version !== avant?.version_avant) {
      await confirmerMisesAJour(borne.id, r.version, (sql, p) => c.query(sql, p));
    }

    // 0. Adoption du catalogue de la machine.
    //
    //    Seulement si le compte n'a RIEN — la garde est dans la transaction, donc
    //    deux bornes qui se synchronisent en meme temps ne peuvent pas importer
    //    deux fois. Passe ce moment, c'est le SaaS qui dicte : une machine ne
    //    reecrit jamais un catalogue que quelqu'un a compose.
    let adopte = 0;
    if (r.catalogue_local && borne.compte_id && borne.lieu_id) {
      const combien = await c.query<{ n: number }>(
        "SELECT COUNT(*)::int n FROM produit WHERE compte_id = $1", [borne.compte_id]);
      if (combien.rows[0].n === 0) {
        adopte = await adopter(c, borne.compte_id, borne.id, r.catalogue_local);
      }
    }

    // 1. Acquittements d'abord : le releve qui suit est deja celui d'apres
    //    chargement, et on ne veut pas le lire comme un ecart inexplique.
    let confirmes = 0;
    const ids = (r.transferts_appliques ?? []).filter(Number.isInteger);
    if (ids.length > 0 && borne.lieu_id) {
      // `RETURNING` plutot qu'une relecture : la clause WHERE ne laisse passer
      // que les transferts encore ouverts, donc ce qui sort d'ici est
      // exactement ce qui vient d'etre confirme — un acquittement rejoue ne
      // recompte rien.
      const u = await c.query<{ lane: number | null; quantite: number }>(`
        UPDATE mouvement SET confirme_le = now()
         WHERE id = ANY($1::bigint[]) AND vers_lieu_id = $2
           AND motif = 'transfert' AND confirme_le IS NULL AND annule_le IS NULL
        RETURNING lane, quantite`,
        [ids, borne.lieu_id]);
      confirmes = u.rowCount ?? 0;

      for (const m of u.rows) {
        if (m.lane === null) continue;
        await c.query(
          "UPDATE canal SET quantite = quantite + $1 WHERE borne_id = $2 AND lane = $3",
          [m.quantite, borne.id, m.lane]);
      }
      if (u.rows.length > 0) {
        evenements.push({ genre: "chargements",
                          unites: u.rows.reduce((s, m) => s + m.quantite, 0),
                          spires: new Set(u.rows.map((m) => m.lane)).size });
      }
    }

    // 1 ter. Les corrections de compteur qu'elle vient de poser. On les ferme
    //     avant de lire son releve : le compteur qu'elle annonce est deja le
    //     corrige, et une correction laissee ouverte repartirait au tour
    //     suivant pour ecraser les ventes survenues depuis.
    const idsCorr = (r.corrections_appliquees ?? []).filter(Number.isInteger);
    if (idsCorr.length > 0) {
      await c.query(`
        UPDATE correction_canal SET applique_le = now()
         WHERE id = ANY($1::bigint[]) AND borne_id = $2 AND applique_le IS NULL`,
        [idsCorr, borne.id]);
    }

    // 1 ter. Les ordres executes. `execute_le IS NULL` rend l'accuse rejouable :
    //     la borne le renvoie tant qu'elle n'a pas lu notre reponse, et seule la
    //     premiere fois l'ecrit — donc l'annonce.
    for (const o of (r.ordres_executes ?? []).slice(0, 20)) {
      if (!Number.isInteger(o.id)) continue;
      const detail = typeof o.detail === "string" ? o.detail.slice(0, 300) : null;
      const fait = (await c.query<{ genre: string; par: string | null }>(`
        UPDATE ordre_borne SET execute_le = now(), ok = $3, detail = $4
         WHERE id = $1 AND borne_id = $2 AND execute_le IS NULL
        RETURNING genre, par`, [o.id, borne.id, o.ok === true, detail])).rows[0];
      if (fait?.genre === "reset_paiement") {
        evenements.push({ genre: "reset_paiement", ok: o.ok === true, detail, par: fait.par });
      }
      if (fait?.genre === "mise_a_jour" && o.ok !== true) {
        evenements.push({ genre: "mise_a_jour", detail, par: fait.par });
      }
    }

    // 2. Les compteurs de la machine.
    //
    // EN UNE SEULE INSTRUCTION, pas une par canal. Chaque aller-retour vers la
    // base coute un demi-tour de reseau, et une transaction ne peut pas les
    // paralleliser — elle tient une connexion unique. Onze spirales faisaient
    // donc vingt-deux allers-retours et frolaient les douze secondes de delai
    // cote borne : le releve expirait, la machine reessayait deux minutes plus
    // tard, et le parc paraissait capricieux. Une machine a soixante canaux
    // n'aurait jamais abouti.
    //
    // `unnest` deplie les tableaux en lignes ; le `LEFT JOIN` sur le SKU resout
    // les produits au passage, et `ON CONFLICT` couvre le canal apparu depuis.
    // ON N'ENREGISTRE QUE DES SPIRES QUI EXISTENT.
    //
    // C'est par ici que les fausses entraient : la route accueillait tout canal
    // annonce par la machine, pour ne pas perdre une spire apparue. Mais une
    // machine dont la vitrine de demonstration inventait une 601 faisait naitre
    // une 601 dans le SaaS — qu'on pouvait ensuite charger, vendre, et qui
    // n'aurait jamais rien distribue.
    //
    // Une adresse hors geometrie est donc ignoree, et comptee pour qu'on le
    // sache plutot que de le deviner.
    const annonces = (r.canaux ?? []).filter(
      (ca) => Number.isInteger(ca.lane) && Number.isInteger(ca.quantite));
    const propres = annonces.filter(
      (ca) => spireValide(Math.ceil(ca.lane / 10), ((ca.lane - 1) % 10) + 1));
    const refuses = annonces.length - propres.length;
    const canaux = propres.length;
    if (canaux > 0) {
      await c.query(`
        INSERT INTO canal (borne_id, lane, rangee, colonne, produit_id,
                           quantite, quantite_borne, capacite, releve_le, releve_borne_le)
        -- UN COMPTEUR NE VAUT QUE POUR UN PRODUIT QU'ON CONNAIT.
        --
        -- Une borne sans plan servable vend sa vitrine d'usine, avec des
        -- quantites de demonstration (4, 3, 2, 5...). On les prenait pour du
        -- stock : la spire naissait a 5, recevait ensuite un vrai produit, et
        -- restait a 5 alors qu'elle etait vide. Un SKU que le compte ne connait
        -- pas — ou le releve de l'echange qui vient d'adopter la vitrine —
        -- ne dit donc rien : nos livres partent de zero, et la lecture de la
        -- machine reste vide plutot que fausse.
        SELECT $1, d.lane, (d.lane - 1) / 10 + 1, (d.lane - 1) % 10 + 1,
               p.id,
               COALESCE(CASE WHEN p.id IS NOT NULL AND NOT $7::boolean THEN d.quantite END, 0),
               CASE WHEN p.id IS NOT NULL AND NOT $7::boolean THEN d.quantite END,
               COALESCE(d.capacite, 10), now(), now()
          FROM unnest($2::int[], $3::text[], $4::int[], $5::int[])
                 AS d(lane, sku, quantite, capacite)
          LEFT JOIN produit p ON p.compte_id = $6 AND p.sku = d.sku
        ON CONFLICT (borne_id, lane) DO UPDATE
          SET quantite_borne  = EXCLUDED.quantite_borne,
              releve_borne_le = now(),
              -- LE SAAS DIT QUOI, LA MACHINE DIT COMBIEN.
              --
              -- Ces deux lignes prenaient l'affectation et la capacite annoncees
              -- par la borne. Un planogramme modifie ici revenait donc a
              -- l'ancien des la synchronisation suivante : la machine annonce ce
              -- qu'elle porte ENCORE, on l'ecrivait par-dessus le changement, et
              -- l'empreinte du catalogue repartait a l'ancienne valeur — la
              -- borne recevait alors son propre ancien plan comme s'il etait
              -- neuf. Le changement etait detruit avant d'avoir pu s'appliquer.
              --
              -- La machine ne redefinit plus ce qu'elle vend — ET NE COMBLE
              -- PLUS UN VIDE NON PLUS. Ce qui restait ici prenait, pour un
              -- canal sans produit, celui que la borne annoncait. Or un canal
              -- sans produit, c'est presque toujours un canal qu'on vient de
              -- VIDER dans le planogramme : la machine recoit le nouveau plan
              -- et, dans le meme echange, releve encore l'inventaire bati sur
              -- l'ancien. Le produit qu'on venait de retirer revenait donc au
              -- releve suivant, a zero, « epuise » — et la borne le recevait
              -- a nouveau comme un plan neuf. L'arrivee d'une machine deja
              -- chargee passe par l'INSERT ci-dessus, canal par canal inconnu,
              -- et par l'adoption du catalogue : elle n'a pas besoin de cette
              -- ligne.
              -- NOTRE COMPTEUR N'EST PLUS TOUCHE ICI.
              --
              -- Il vaut le solde d'ouverture pris a l'appairage, augmente des
              -- transferts confirmes et diminue des ventes distribuees : des
              -- EVENEMENTS, tous traites plus bas dans cette meme transaction.
              -- Le prendre du releve rendait toute correction impossible — un
              -- chargement saisi dans le SaaS disparaissait des que la machine
              -- reparlait, et l'exploitant n'avait aucun moyen de dire « non,
              -- j'en ai remis douze ».
              releve_le  = now()`,
        [borne.id,
         propres.map((ca) => ca.lane),
         propres.map((ca) => ca.sku ?? null),
         propres.map((ca) => ca.quantite),
         propres.map((ca) => ca.capacite ?? null),
         borne.compte_id, adopte > 0]);
    }

    // 3. Les ventes. Le mouvement n'est cree que si la vente etait nouvelle :
    //    `RETURNING` ne rend rien quand le conflit a joue.
    let retenues = 0;
    // Les spires qui viennent d'atteindre leur seuil « bas » dans ce releve.
    const basses: { lane: number; nom: string | null; reste: number; ailleurs: number }[] = [];
    const neufs = (r.ventes ?? []).length > 0 && await baseMigree((sql) => c.query(sql));
    // LES PRODUITS DU LOT EN UNE LECTURE, pas une par vente : cinquante ventes
    // faisaient cinquante allers-retours avant meme d'ecrire quoi que ce soit.
    const skus = [...new Set((r.ventes ?? []).map((v) => v?.sku).filter((s): s is string => typeof s === "string" && !!s))];
    const parSku = new Map((skus.length > 0
      ? (await c.query<{ id: number; nom: string; sku: string }>(
          "SELECT id, nom, sku FROM produit WHERE compte_id = $1 AND sku = ANY($2::text[])",
          [borne.compte_id, skus])).rows
      : []).map((p) => [p.sku, p]));
    for (const v of r.ventes ?? []) {
      // UNE VENTE ILLISIBLE EST ECARTEE, PAS LE RELEVE. Un prix ou une date
      // impossible faisait echouer l'INSERT, donc toute la transaction : la
      // machine renvoyait le meme lot a chaque tour, et plus rien n'entrait.
      const raison = venteInvalide(v);
      if (raison) {
        console.warn(`releve borne ${borne.id} : vente ignoree (${raison})`,
                     JSON.stringify(v).slice(0, 300));
        continue;
      }
      if (!CONNUS.has(v.statut)) continue;
      const voulu = statutRecu(r.version, v.statut, v.lane);
      const statut = neufs ? voulu : rabattu(voulu);
      const trouve = v.sku ? parSku.get(v.sku) ?? null : null;
      const produit = trouve?.id ?? null;
      // Le rang de l'article dans la commande, depuis la 5.13. Il fait partie de
      // la cle : sans lui, deux articles servis par la meme spirale n'en font
      // qu'un, et le stock comme le chiffre en perdent un.
      //
      // Tant que la base n'a pas recu la migration, on ecrit comme avant : la
      // colonne n'existe pas et la cle n'a que trois colonnes. Un INSERT qui
      // les nommerait ferait echouer tout le releve.
      //
      // L'HEURE DE LA MACHINE EST EN UTC, SANS DECALAGE (« AAAA-MM-JJ HH:MM:SS ») :
      // lue en `timestamptz`, elle prendrait le fuseau de la session. Un « Z »
      // final est ignore par le cast ; ponytail: un decalage explicite (+02:00)
      // le serait aussi — a traiter si une machine en envoie un jour.
      const article = Number.isInteger(v.article) ? v.article : null;
      const prix = Math.max(0, Math.round(v.prix_centimes));
      // Seule une distribution confirmee sort du stock. Un litige est un
      // probleme d'argent, pas de marchandise : elle est toujours dans la machine.
      const sort = statut === "distribue" && !!produit && !!borne.lieu_id;
      /**
       * LA VENTE, SON MOUVEMENT ET SON CANAL EN UNE INSTRUCTION, pas trois.
       *
       * Le mouvement et le canal ne partent que si la vente etait nouvelle :
       * `ins` ne rend rien quand le conflit a joue, et les deux autres s'y
       * accrochent. Les ventes restent ecrites UNE PAR UNE, dans l'ordre du
       * lot : le seuil d'une spire se franchit donc toujours au passage exact.
       *
       * Le canal suit la vente. `GREATEST` parce qu'un compteur negatif ne veut
       * rien dire : si la machine a distribue plus que ce que nous pensions
       * qu'elle portait, c'est notre chiffre qui etait faux, et l'ecart avec le
       * sien le dira mieux qu'un nombre en dessous de zero.
       */
      const ins = await c.query<{ id: number; quantite: number | null; seuil_bas: number | null }>(`
        WITH ins AS (
          INSERT INTO vente (borne_id, commande_id, ${neufs ? "article, " : ""}lane, produit_id, prix_c, statut, faite_le)
          VALUES ($1, $2, ${neufs ? "$11, " : ""}$3, $4, $5, $6, $7::timestamp AT TIME ZONE 'UTC')
          ON CONFLICT (borne_id, commande_id, lane${neufs ? ", article" : ""}) DO NOTHING
          RETURNING id),
        mv AS (
          INSERT INTO mouvement (compte_id, produit_id, de_lieu_id, quantite, motif,
                                 lane, par, fait_le, confirme_le, vente_id)
          SELECT $8, $4, $9, 1, 'vente', $3, 'borne',
                 $7::timestamp AT TIME ZONE 'UTC', $7::timestamp AT TIME ZONE 'UTC', ins.id
            FROM ins WHERE $10::boolean),
        ca AS (
          UPDATE canal SET quantite = GREATEST(0, quantite - 1)
           WHERE borne_id = $1 AND lane = $3 AND $10::boolean AND EXISTS (SELECT 1 FROM ins)
          RETURNING quantite, seuil_bas)
        SELECT ins.id, ca.quantite, ca.seuil_bas FROM ins LEFT JOIN ca ON true`,
        [borne.id, v.commande_id, v.lane ?? null, produit, prix, statut, v.faite_le,
         borne.compte_id, borne.lieu_id, sort,
         // L'article en dernier : sans la migration, il n'a pas de place dans
         // l'instruction, et un parametre que rien ne nomme ferait tout echouer.
         ...(neufs ? [article] : [])]);
      if (ins.rowCount === 0) continue;
      retenues++;
      nouvelles.push({ nom: trouve?.nom ?? v.sku ?? null, prix_c: prix, lane: v.lane ?? null, statut });

      if (sort && v.lane !== null && v.lane !== undefined) {
        const n = ins.rows[0].quantite ?? undefined;
        // La spire vient de vendre son dernier article, ou d'atteindre son
        // seuil « bas » : c'est le moment de le dire, pas au prochain
        // inventaire — en precisant ce qu'il en reste sur les autres spires
        // de la machine, qui sert la suivante.
        //
        // LE SEUIL SE FRANCHIT UNE FOIS. On ventile les ventes une par une :
        // le compteur passe donc exactement par la valeur du seuil, et c'est
        // a ce passage-la qu'on previent — pas a chaque vente d'apres.
        if (n === 0 || (n !== undefined && n > 0 && n === ins.rows[0].seuil_bas)) {
          const ailleurs = (await c.query<{ n: number }>(`
            SELECT COALESCE(SUM(quantite), 0)::int AS n FROM canal
             WHERE borne_id = $1 AND produit_id = $2 AND lane <> $3`, [borne.id, produit, v.lane]))
            .rows[0]?.n ?? 0;
          if (n === 0) videes.push({ lane: v.lane, nom: trouve?.nom ?? null, ailleurs });
          else basses.push({ lane: v.lane, nom: trouve?.nom ?? null, reste: n, ailleurs });
        }
      }
    }
    if (basses.length > 0) evenements.push({ genre: "basses", canaux: basses });

    // Meme regle que /attente : un transfert que la machine ne peut pas
    // appliquer ne la garde pas au rythme vif.
    const attente = await c.query<{ n: number }>(`
      SELECT COUNT(*)::int n FROM mouvement m
        JOIN canal c ON c.borne_id = $2 AND c.lane = m.lane
        LEFT JOIN produit p ON p.id = c.produit_id
       WHERE m.vers_lieu_id = $1 AND m.motif = 'transfert'
         AND m.confirme_le IS NULL AND m.annule_le IS NULL
         AND m.fait_le > now() - interval '7 days'
         AND ${sqlCanalServi("c", "p")}`, [borne.lieu_id, borne.id]);

    return { canaux, refuses, retenues, confirmes, adopte, attente: attente.rows[0].n };
  });

  // Cette machine parle : c'est l'occasion de chercher celles qui se taisent.
  // La minuterie du serveur fait deja la ronde ; ceci la remplace la ou elle
  // ne tourne pas — une plateforme qui endort le serveur entre deux requetes.
  veillerSiLeMoment();

  // Les telephones, apres la reponse (voir `apres`). Une borne sans compte n'a
  // personne a prevenir.
  const distribuees = nouvelles.filter((v) => v.statut === "distribue");
  const incidents = nouvelles.filter((v) => (A_REGARDER as readonly string[]).includes(v.statut));
  if (distribuees.length > 0) evenements.push({ genre: "ventes", ventes: distribuees });
  if (incidents.length > 0) evenements.push({ genre: "incidents", incidents });
  if (videes.length > 0) evenements.push({ genre: "vides", canaux: videes });
  if (borne.compte_id && evenements.length > 0) {
    const compte_id = borne.compte_id;
    apres("notifications", () => signaler(compte_id, { id: borne.id, nom: borne.nom }, evenements));
  }
  // Des ventes distribuees par une vraie machine peuvent debloquer des badges —
  // la dizaine, la centaine, le noctambule — pour toute l'equipe du compte. Une
  // borne de demonstration n'en fait gagner aucun : on ne la compte meme pas.
  if (borne.compte_id && distribuees.length > 0 && !(borne.jeton ?? "").startsWith("demo_")) {
    const compte_id = borne.compte_id;
    apres("badges", () => evaluerLeCompte(compte_id));
  }

  return Response.json({
    ok: true,
    canaux: bilan.canaux,
    canaux_refuses: bilan.refuses,   // adresses hors des dix spires
    catalogue_adopte: bilan.adopte,
    ventes_retenues: bilan.retenues,
    transferts_confirmes: bilan.confirmes,
    transferts_en_attente: bilan.attente,
    prochain_appel_s: bilan.attente > 0 ? RYTHME_VIF : RYTHME_CALME,
    // La borne ecoute ce canal au lieu de tenir l'attente longue ouverte.
    temps_reel: tempsReelDeBorne(borne.id),
  });
}

/** Ce qui rend une vente remontee inutilisable, ou null si elle est saine. */
function venteInvalide(v: unknown): string | null {
  if (!v || typeof v !== "object") return "pas un objet";
  const o = v as Record<string, unknown>;
  if (typeof o.commande_id !== "string" || !o.commande_id) return "commande_id";
  if (typeof o.statut !== "string") return "statut";
  if (typeof o.prix_centimes !== "number" || !Number.isInteger(o.prix_centimes) || o.prix_centimes < 0) {
    return "prix_centimes";
  }
  if (typeof o.faite_le !== "string" || Number.isNaN(Date.parse(o.faite_le))) return "faite_le";
  if (o.lane !== null && o.lane !== undefined && !Number.isInteger(o.lane)) return "lane";
  if (o.sku !== null && o.sku !== undefined && typeof o.sku !== "string") return "sku";
  return null;
}

/**
 * Adopte le catalogue d'une borne dans un compte encore vierge.
 *
 * ON ADOPTE LE CATALOGUE ET LE PLAN, PAS LES QUANTITES. Ce qu'une borne propose
 * a un compte vierge est sa vitrine d'usine, et ses quantites sont un decor : en
 * faire un solde d'ouverture inscrivait quarante unites que personne n'avait
 * chargees. Les spires naissent vides ; le premier reassort les remplit.
 */
async function adopter(c: PgClient, compte_id: number, borne_id: number,
                       cat: CatalogueLocal): Promise<number> {
  const parNom = new Map<string, number>();
  let ordre = 10;
  for (const k of cat.categories ?? []) {
    const nom = String(k.nom ?? "").trim();
    if (!nom) continue;
    const r = await c.query<{ id: number }>(`
      INSERT INTO categorie (compte_id, nom, ordre) VALUES ($1,$2,$3)
      ON CONFLICT (compte_id, nom) DO UPDATE SET nom = EXCLUDED.nom RETURNING id`,
      [compte_id, nom, k.ordre ?? ordre]);
    parNom.set(nom, r.rows[0].id);
    ordre += 10;
  }

  const parSku = new Map<string, number>();
  let n = 0;
  for (const p of cat.produits ?? []) {
    const sku = String(p.sku ?? "").trim().toUpperCase();
    const nom = String(p.nom ?? "").trim();
    if (!sku || !nom) continue;
    let cid = p.categorie ? parNom.get(p.categorie) ?? null : null;
    if (p.categorie && !cid) {
      const k = await c.query<{ id: number }>(`
        INSERT INTO categorie (compte_id, nom, ordre) VALUES ($1,$2,$3)
        ON CONFLICT (compte_id, nom) DO UPDATE SET nom = EXCLUDED.nom RETURNING id`,
        [compte_id, p.categorie, ordre]);
      cid = k.rows[0].id; parNom.set(p.categorie, cid); ordre += 10;
    }
    const r = await c.query<{ id: number }>(`
      INSERT INTO produit (compte_id, sku, nom, categorie_id, prix_vente_c, age_min, capteur_fiable)
      VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (compte_id, sku) DO UPDATE SET nom = EXCLUDED.nom RETURNING id`,
      [compte_id, sku, nom, cid, Math.max(0, Math.round(p.prix_centimes ?? 0)),
       p.age_min ?? 0, p.capteur_fiable ?? true]);
    parSku.set(sku, r.rows[0].id);
    n++;
  }

  for (const ca of cat.planogramme ?? []) {
    // Memes exigences que les canaux du releve : une spire qui existe, des
    // compteurs entiers. Une 601 de vitrine adoptee ici se chargerait et se
    // vendrait sans jamais rien distribuer.
    if (!Number.isInteger(ca.lane)) continue;
    const rangee = Math.ceil(ca.lane / 10), colonne = ((ca.lane - 1) % 10) + 1;
    if (!spireValide(rangee, colonne)) continue;
    if ((ca.rangee !== undefined && ca.rangee !== rangee)
        || (ca.colonne !== undefined && ca.colonne !== colonne)) continue;
    const capacite = ca.capacite ?? 10;
    if (!Number.isInteger(capacite) || capacite < 1) continue;
    const seuil = Number.isInteger(ca.seuil_bas) && ca.seuil_bas! >= 0 ? ca.seuil_bas! : 2;
    const pid = ca.sku ? parSku.get(String(ca.sku).toUpperCase()) ?? null : null;
    await c.query(`
      INSERT INTO canal (borne_id, lane, rangee, colonne, produit_id, quantite, quantite_borne,
                         capacite, seuil_bas, releve_le, releve_borne_le)
      VALUES ($1,$2,$3,$4,$5,0,NULL,$6,$7, now(), now())
      ON CONFLICT (borne_id, lane) DO UPDATE
        SET produit_id = EXCLUDED.produit_id, capacite = EXCLUDED.capacite,
            seuil_bas = EXCLUDED.seuil_bas, quantite = 0, quantite_borne = NULL,
            releve_le = now(), releve_borne_le = now()`,
      [borne_id, ca.lane, rangee, colonne, pid, capacite, seuil]);

  }
  return n;
}
