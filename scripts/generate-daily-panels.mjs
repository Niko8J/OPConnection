// Genera por adelantado los paneles del reto diario (Novato / Supernova / Yonko) y los guarda en
// Firestore (colección "dailyPuzzles"), para que no dependan de que un jugador sea el primero en
// pedirlos ese día. Lo ejecuta GitHub Actions (ver .github/workflows/generate-daily-panels.yml).
//
// La lógica de generación NO está duplicada aquí: se lee directamente de index.html (las mismas
// funciones que usa la web: buildBoardGroups, etc.) y se ejecuta con personajes.json. Así, si
// cambias las reglas de generación en index.html, este script las usa solas.
//
// Qué hace, para cada uno de los próximos días (hoy, mañana y pasado) que aún no tenga panel:
//   - Genera las tres dificultades de una en una, viendo las demás, para que no se solapen
//     entre sí (ni categorías ni personajes) y no repitan categorías de los últimos días.
//   - Si no hay forma de cumplirlo todo a la vez, va relajando las condiciones por pasos (primero
//     lo de los días anteriores, luego lo demás), en vez de tirarlas todas de golpe.
//   - Nunca pisa el panel de hoy ni de días pasados si ya existe (puede que alguien ya lo haya
//     jugado). Los de días FUTUROS sí los revisa: si desde que se generaron has quitado un
//     personaje o cambiado tags de personajes.json y el panel ya no es válido, lo regenera.

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DAILY_DIFFICULTIES = ["facil", "media", "dificil"];
const DAYS_AHEAD = 2;       // además de hoy: mañana y pasado mañana
// Cuántos días atrás se evita repetir categoría, según cuántas categorías tiene cada dificultad
// (cada día gasta 4): con pocas (Novato, ~44) una ventana grande las agotaría; con muchas (Yonko,
// ~86) se puede mirar bastante más atrás. Igual que RECENT_DAYS_TO_AVOID en index.html.
const RECENT_DAYS_BY_DIFFICULTY = { facil: 6, media: 8, dificil: 14 };
// Días más cercanos en los que además se evitan categorías PARECIDAS (igual que SIMILAR_CHECK_DAYS en index.html).
const SIMILAR_CHECK_DAYS = 4;
// Categorías "hermanas" que no deben salir el mismo día (en ninguna dificultad) ni con pocos días de
// separación (en ninguna dificultad): si una sale cerca de una fecha, las demás de su lista se evitan.
// Igual que LINKED_GROUPS y LINKED_GAP_DAYS en index.html.
const LINKED_GROUPS = [
  ["Banda: Piratas de Thriller Bark", "Raza: Zombies"],
  ["Raza: Gigantes artificiales", "Raza: Gigantes ancestrales", "Titulo: Numbers de los Piratas Bestia"],
  ["Raza: Lunarian", "Raza: Clones", "Titulo: Seraphim"],
  ["Banda: Piratas de Big Mom", "Banda: Familia Charlotte"],
  ["Fruta: Fruta del diablo: Zoan prehistórica", "Titulo: Tobiroppos de los Piratas Bestia"],
  ["Titulo: Yonko", "Recompensa: Recompensa: tres mil millones o más"],
  ["Banda: Piratas de Barbablanca", "Afiliacion: Comandantes de Barbablanca"],
  ["Especialidad: Ninjas", "Afiliacion: Espías de Orochi"],
  ["Banda: Banda: Cross Guild", "Banda: Piratas de Buggy"],
  ["Origen: Villa Syrup", "Banda: Piratas de Usopp"]
];
const LINKED_GAP_DAYS = 4;

// ---------- Sacar de index.html las funciones de generación ----------

// Devuelve el texto de un bloque de index.html que empieza en la línea que cumpla "startRegex"
// y termina en la primera línea posterior con exactamente 2 espacios de sangría y la llave de
// cierre (el archivo está formateado así de forma consistente dentro de su <script>).
function extractBlock(lines, startRegex, label) {
  const i = lines.findIndex(l => startRegex.test(l));
  if (i < 0) throw new Error(`No encuentro "${label}" en index.html (¿se ha renombrado o movido?)`);
  const first = lines[i];
  // Declaración de una sola línea (p. ej. const COLORS = [...];)
  if (/^\s*const\s/.test(first) && /;\s*(\/\/.*)?$/.test(first)) return first;
  const closing = /^function|^\s*function/.test(first) ? /^  \}\s*$/ : /^  \};?\s*$/;
  for (let j = i + 1; j < lines.length; j++) {
    if (closing.test(lines[j])) return lines.slice(i, j + 1).join("\n");
  }
  throw new Error(`No encuentro dónde termina "${label}" en index.html`);
}

export function loadGenerator(indexHtml, database) {
  const lines = indexHtml.split("\n");
  const blocks = [
    [/^  const COLORS\s*=/, "COLORS"],
    [/^  function parseTagEntries\(/, "parseTagEntries"],
    [/^  function getCategoryFamily\(/, "getCategoryFamily"],
    [/^  function shuffle\(/, "shuffle"],
    [/^  const HARD_MODE_MUST_INCLUDE_ONE_OF\s*=/, "HARD_MODE_MUST_INCLUDE_ONE_OF"],
    [/^  const CATEGORIAS_SOLO_INFINITO\s*=/, "CATEGORIAS_SOLO_INFINITO"],
    [/^  function pickCharsForGroup\(/, "pickCharsForGroup"],
    [/^  function buildBoardGroups\(/, "buildBoardGroups"],
    [/^  function serializeBoardGroups\(/, "serializeBoardGroups"]
  ].map(([re, label]) => extractBlock(lines, re, label));

  // pickCharsForGroup (index.html) mira la sesión del jugador y las constantes de Pandaman, que aquí
  // no existen: se declaran vacías (sin sesión, Pandaman nunca sale; además solo es para Infinito).
  const sandbox = {
    Math, console, database,
    currentUser: null, currentUserProfile: null,
    PANDAMAN_CHANCE: 0, PANDAMAN_GROUP: "", PANDAMAN_ID: ""
  };
  vm.createContext(sandbox);
  vm.runInContext(blocks.join("\n\n"), sandbox, { filename: "index.html (funciones extraídas)" });
  return vm.runInContext("({ buildBoardGroups, serializeBoardGroups, shuffle, parseTagEntries, CATEGORIAS_SOLO_INFINITO })", sandbox);
}

// ---------- Fechas (mismas reglas que la web) ----------

// Clave del "día lógico" en hora de España, con el cambio de día a las 00:01 (igual que
// getMadridDailyKey en index.html).
export function getMadridDailyKey(now = Date.now()) {
  const adjusted = new Date(now - 60 * 1000);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(adjusted);
  const map = {};
  parts.forEach(p => { map[p.type] = p.value; });
  return `${map.year}-${map.month}-${map.day}`;
}

export function addDays(dateKey, delta) {
  const [y, m, d] = dateKey.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

// ---------- Comprobar que un panel ya guardado sigue siendo válido ----------

// Un panel guardado son solo nombres de categoría e IDs de personaje. Si después se cambia
// personajes.json (se quita un personaje, se cambia o añade un tag), puede dejar de cuadrar.
// Devuelve null si sigue siendo válido, o un texto con el motivo si no.
export function whyPanelInvalid(gen, database, difficulty, groups) {
  if (!Array.isArray(groups) || groups.length !== 4) return "no tiene 4 categorías";
  const byId = new Map(database.map(c => [c.id, c]));
  const hasTag = (char, key, value, onlyDifficulty) => Object.entries(char.tags || {}).some(([k, data]) =>
    k === key && gen.parseTagEntries(data).some(e => e.value === value && (!onlyDifficulty || e.difficulty === onlyDifficulty)));
  const split = name => { const i = name.indexOf(": "); return [name.slice(0, i), name.slice(i + 2)]; };
  const seen = new Set();
  for (const g of groups) {
    // las categorías con fusión ya no salen en los retos diarios (solo en Infinito): se rehace el panel
    if (gen.CATEGORIAS_SOLO_INFINITO && gen.CATEGORIAS_SOLO_INFINITO.has(g.name)) return `"${g.name}" solo sale en Infinito`;
    if (!g.characterIds || g.characterIds.length !== 4) return `"${g.name}" no tiene 4 personajes`;
    const [key, value] = split(g.name);
    for (const id of g.characterIds) {
      const char = byId.get(id);
      if (!char) return `el personaje "${id}" ya no existe`;
      if (seen.has(id)) return `el personaje "${id}" está repetido`;
      seen.add(id);
      // misma condición con la que se arman los grupos: el tag con ESA dificultad
      if (!hasTag(char, key, value, difficulty)) return `"${id}" ya no tiene el tag "${g.name}" en esta dificultad`;
    }
  }
  // ningún personaje de un grupo debe encajar también en otro grupo del mismo panel
  for (const g of groups) for (const other of groups) {
    if (g === other) continue;
    const [key, value] = split(other.name);
    for (const id of g.characterIds) {
      if (hasTag(byId.get(id), key, value, null)) return `"${id}" (de "${g.name}") también encaja en "${other.name}"`;
    }
  }
  return null;
}

// ---------- Generación de un día ----------

// "store" tiene dos métodos (así este módulo se puede probar sin Firestore de verdad):
//   get(dateKey, difficulty)            -> groups [{name, characterIds}] o null si no existe
//   create(dateKey, difficulty, groups) -> true si lo creó, false si ya existía
//   remove(dateKey, difficulty)         -> borra el panel (solo se usa en días futuros inválidos)
export async function generateDay({ gen, database, store, dateKey, today, log = console.log }) {
  const made = {};
  const groupsOf = {}; // groups de cada dificultad de este día (existentes o recién generadas)

  for (const difficulty of DAILY_DIFFICULTIES) {
    groupsOf[difficulty] = await store.get(dateKey, difficulty);
    // Solo en días futuros (nadie puede haberlo jugado todavía): si ya no es válido, se rehace.
    if (groupsOf[difficulty] && today && dateKey > today) {
      const why = whyPanelInvalid(gen, database, difficulty, groupsOf[difficulty]);
      if (why) {
        log(`  ${dateKey} ${difficulty}: el panel guardado ya no es válido (${why}); se regenera`);
        await store.remove(dateKey, difficulty);
        groupsOf[difficulty] = null;
      }
    }
  }

  for (const difficulty of DAILY_DIFFICULTIES) {
    if (groupsOf[difficulty]) { log(`  ${dateKey} ${difficulty}: ya existe, no se toca`); continue; }

    // Lo que usan ya las otras dificultades de este día
    const siblingNames = new Set(), siblingChars = new Set();
    for (const other of DAILY_DIFFICULTIES) {
      if (other === difficulty || !groupsOf[other]) continue;
      groupsOf[other].forEach(g => { siblingNames.add(g.name); g.characterIds.forEach(id => siblingChars.add(id)); });
    }
    // Categorías de los últimos días de ESTA dificultad, de más reciente a más antiguo
    const recentByDay = [];
    const recentWindow = RECENT_DAYS_BY_DIFFICULTY[difficulty] || 4;
    for (let i = 1; i <= recentWindow; i++) {
      const groups = await store.get(addDays(dateKey, -i), difficulty);
      recentByDay.push(new Set((groups || []).map(g => g.name)));
    }
    const recentNames = n => new Set(recentByDay.slice(0, n).flatMap(s => [...s]));
    const union = (...sets) => new Set(sets.flatMap(s => [...s]));

    // Categorías "hermanas" (p. ej. Thriller Bark y Zombies): si alguna salió hoy en otra dificultad,
    // o en los días cercanos (antes o después, si ya existen) en cualquier dificultad, se evitan las otras.
    const nearby = new Set();
    for (let off = -LINKED_GAP_DAYS; off <= LINKED_GAP_DAYS; off++) {
      for (const other of DAILY_DIFFICULTIES) {
        if (off === 0) { (groupsOf[other] || []).forEach(g => nearby.add(g.name)); continue; }
        const gs = await store.get(addDays(dateKey, off), other);
        (gs || []).forEach(g => nearby.add(g.name));
      }
    }
    const linkedNames = new Set();
    for (const set of LINKED_GROUPS) {
      for (const used of set) {
        if (nearby.has(used)) set.forEach(n => { if (n !== used) linkedNames.add(n); });
      }
    }

    // De más a menos exigente: se relaja primero lo de los días anteriores, y solo si aun así
    // no hay forma, lo demás. (Antes, la web tiraba todas las condiciones a la vez.)
    const tiers = [
      // "similar": además de esos nombres, se evitan las categorías PARECIDAS a las de los últimos
      // días (ver similarExcludedNames en buildBoardGroups de index.html).
      { label: "completo", names: union(siblingNames, linkedNames, recentNames(recentWindow)), chars: siblingChars, similar: recentNames(SIMILAR_CHECK_DAYS) },
      { label: "sin repetir solo los 4 últimos días", names: union(siblingNames, linkedNames, recentNames(4)), chars: siblingChars, similar: recentNames(4) },
      { label: "sin repetir solo los 2 últimos días", names: union(siblingNames, linkedNames, recentNames(2)), chars: siblingChars, similar: recentNames(2) },
      { label: "sin mirar días anteriores", names: union(siblingNames, linkedNames), chars: siblingChars, similar: new Set() },
      { label: "solo personajes distintos", names: new Set(linkedNames), chars: siblingChars, similar: new Set() },
      { label: "sin restricciones", names: new Set(), chars: new Set(), similar: new Set() }
    ];

    let result = null, used = null;
    for (const tier of tiers) {
      const r = gen.buildBoardGroups(difficulty, false, gen.shuffle, tier.names, tier.chars, tier.similar);
      if (!r.error && r.groups) { result = r; used = tier.label; break; }
    }
    if (!result) throw new Error(`No se pudo generar ningún panel para ${dateKey} ${difficulty}`);

    const groups = gen.serializeBoardGroups(result.groups);
    const created = await store.create(dateKey, difficulty, groups);
    if (!created) {
      // Un jugador se nos adelantó justo ahora: nos quedamos con el suyo.
      groupsOf[difficulty] = await store.get(dateKey, difficulty);
      log(`  ${dateKey} ${difficulty}: ya lo había creado alguien, no se toca`);
      continue;
    }
    groupsOf[difficulty] = groups;
    made[difficulty] = used;
    log(`  ${dateKey} ${difficulty}: creado (${used}) → ${groups.map(g => g.name).join(" | ")}`);
  }
  return made;
}

export async function generateAhead({ gen, database, store, today = getMadridDailyKey(), log = console.log }) {
  const summary = {};
  for (let i = 0; i <= DAYS_AHEAD; i++) {
    const dateKey = addDays(today, i);
    summary[dateKey] = await generateDay({ gen, database, store, dateKey, today, log });
  }
  return summary;
}

// ---------- Firestore (solo cuando se ejecuta de verdad) ----------

async function main() {
  const rawKey = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!rawKey) throw new Error("Falta el secreto FIREBASE_SERVICE_ACCOUNT (la clave de cuenta de servicio de Firebase).");
  const admin = (await import("firebase-admin")).default;
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(rawKey)) });
  const db = admin.firestore();

  const indexHtml = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const database = JSON.parse(fs.readFileSync(path.join(ROOT, "personajes.json"), "utf8"));
  const gen = loadGenerator(indexHtml, database);

  const store = {
    async get(dateKey, difficulty) {
      const snap = await db.collection("dailyPuzzles").doc(`${dateKey}_${difficulty}`).get();
      return snap.exists ? snap.data().groups : null;
    },
    async create(dateKey, difficulty, groups) {
      try {
        // create() (no set()): falla si el documento ya existe, así nunca se pisa un panel.
        await db.collection("dailyPuzzles").doc(`${dateKey}_${difficulty}`).create({
          groups, createdAt: admin.firestore.FieldValue.serverTimestamp(), createdBy: "github-action"
        });
        return true;
      } catch (e) {
        if (e.code === 6 || /already exists/i.test(String(e.message))) return false; // ALREADY_EXISTS
        throw e;
      }
    },
    async remove(dateKey, difficulty) {
      await db.collection("dailyPuzzles").doc(`${dateKey}_${difficulty}`).delete();
    }
  };

  console.log(`Hoy (hora de España): ${getMadridDailyKey()} — ${database.length} personajes`);
  await generateAhead({ gen, database, store });
  console.log("Listo.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error(e); process.exit(1); });
}
