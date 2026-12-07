// Les quantites de vitrine d'une borne neuve ne deviennent pas du stock.
//
//   DATABASE_URL=postgresql://...@localhost/redbox_test node scripts/essai-vitrine.mjs http://localhost:4399
//
// Il ecrit dans la base : il refuse tout ce qui n'est pas local.
//
// CE QU'IL PROUVE. Une borne sans plan servable annonce sa vitrine d'usine, avec
// des quantites de decor. Ni le releve (compte deja garni) ni l'adoption (compte
// vierge) ne doivent en faire du stock ; un produit que le compte connait, lui,
// garde son compteur.
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import pg from "pg";

const base = process.argv[2] ?? "http://localhost:4310";
const url = process.env.DATABASE_URL ?? "";
if (!/@?(127\.0\.0\.1|localhost)[:/]/.test(url)) {
  console.error("refusé : DATABASE_URL doit être une base locale.");
  process.exit(1);
}
const c = new pg.Client({ connectionString: url });
await c.connect();
const un = async (sql, p = []) => (await c.query(sql, p)).rows[0];

async function borneNeuve() {
  const compte = (await un("INSERT INTO compte (nom) VALUES ('Essai vitrine') RETURNING id")).id;
  const lieu = (await un("INSERT INTO lieu (compte_id, genre, nom) VALUES ($1,'borne','Essai') RETURNING id", [compte])).id;
  const jeton = "essai_" + randomBytes(16).toString("hex");
  const borne = (await un(`INSERT INTO borne (compte_id, lieu_id, nom, jeton, appairee_le, version)
                           VALUES ($1,$2,'Essai vitrine',$3, now(), '5.34') RETURNING id`, [compte, lieu, jeton])).id;
  return { compte, borne, jeton };
}
async function relever(jeton, corps) {
  const r = await fetch(`${base}/api/borne/etat`, {
    method: "POST", headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
    body: JSON.stringify({ version: "5.34", ...corps }),
  });
  assert.equal(r.status, 200, `releve : ${r.status} ${await r.clone().text()}`);
  return r.json();
}
const canaux = async (borne) => Object.fromEntries((await c.query(
  "SELECT lane, quantite, quantite_borne FROM canal WHERE borne_id = $1", [borne]))
  .rows.map((k) => [k.lane, [k.quantite, k.quantite_borne]]));

// ---------------------------------------------- 1. un compte qui a son catalogue
{
  const { compte, borne, jeton } = await borneNeuve();
  const kinder = (await un("INSERT INTO produit (compte_id, sku, nom) VALUES ($1,'KINDER','Kinder') RETURNING id", [compte])).id;
  // Une spire que l'exploitant a deja chargee : six unites dans nos livres.
  await c.query(`INSERT INTO canal (borne_id, lane, rangee, colonne, produit_id, quantite, quantite_borne)
                 VALUES ($1,32,4,2,$2,6,6)`, [borne, kinder]);

  await relever(jeton, { canaux: [
    { lane: 1, sku: "VAPE-MEN", quantite: 4, capacite: 10 },   // vitrine
    { lane: 21, sku: "POP-15", quantite: 5, capacite: 10 },    // vitrine
    { lane: 22, sku: "KINDER", quantite: 3, capacite: 10 },    // un vrai produit, deja en machine
    { lane: 32, sku: "HYG-PRE", quantite: 6, capacite: 10 },   // vitrine sur une spire connue
  ] });
  assert.deepEqual(await canaux(borne), {
    1: [0, null], 21: [0, null],   // le decor ne compte pas, et ne passe pas pour une lecture
    22: [3, 3],                    // la machine deja chargee d'un produit connu : on la croit
    32: [6, null],                 // nos livres ne bougent pas ; la lecture d'un autre produit ne vaut rien
  }, "releve d'une borne en vitrine");
}

// ---------------------------------------------------------- 2. un compte vierge
{
  const { compte, borne, jeton } = await borneNeuve();
  const plan = [{ lane: 1, sku: "VAPE-MEN", quantite: 4, capacite: 10 },
                { lane: 21, sku: "POP-15", quantite: 5, capacite: 10 }];
  const j = await relever(jeton, {
    catalogue_local: {
      categories: [{ nom: "Vapes" }],
      produits: [{ sku: "VAPE-MEN", nom: "Vape menthe", categorie: "Vapes", prix_centimes: 990 },
                 { sku: "POP-15", nom: "Pop", prix_centimes: 500 }],
      planogramme: plan,
    },
    canaux: plan,
  });
  assert.equal(j.catalogue_adopte, 2, "le catalogue est adopté");
  assert.deepEqual(await canaux(borne), { 1: [0, null], 21: [0, null] }, "adoption : spires vides");
  assert.equal((await un("SELECT COUNT(*)::int n FROM mouvement WHERE compte_id = $1", [compte])).n, 0,
               "adoption : aucun solde d'ouverture");
  assert.equal((await un("SELECT COUNT(*)::int n FROM canal WHERE borne_id = $1 AND produit_id IS NOT NULL", [borne])).n, 2,
               "adoption : le plan est repris");
}

await c.end();
console.log("vitrine : les quantités de décor ne deviennent pas du stock.");
