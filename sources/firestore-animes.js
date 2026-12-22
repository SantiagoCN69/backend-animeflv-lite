// Escrituras de la colección `datos-animes` en Firestore.
//
// La API de Render es la fuente de verdad: los campos que devuelve
// /api/anime y /api/episode ganan siempre. Firestore solo conserva lo que
// la API no devuelve: `manual`, servidores agregados por episodio y los
// campos TMDB (tmdbId, tmdbSeason, tmdbMediaType).
//
// `episodios` se guarda como MAPA { ep_N: {...} } en vez de array: así el
// merge de Firestore conserva los `servidores` de cada episodio y los
// capítulos manuales sin lecturas extra, y /api/anime/servidores puede
// hacer arrayUnion por ruta de puntos. Los documentos antiguos en formato
// array se convierten de forma perezosa la primera vez que se escriben.
//
// La lógica de fusión es un port fiel de scripts/anime.js y scripts/ver.js
// del frontend para que el documento quede exactamente igual que si lo
// hubiera escrito el cliente.

const { cert, getApps, initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');

let firebaseApp;

function getApp() {
  if (!firebaseApp) {
    firebaseApp = getApps()[0] || initializeApp({
      credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
      databaseURL: process.env.FIREBASE_DATABASE_URL
    });
  }
  return firebaseApp;
}

function getDb() {
  return getFirestore(getApp());
}

function docRef(animeId) {
  return getDb().collection('datos-animes').doc(animeId);
}

// Caché en memoria: hash del payload normalizado por animeId.
// La API devuelve los mismos datos para el mismo anime miles de veces al
// día; sin este caché cada request pagaba una transacción (1 lectura de
// Firestore) aunque nada hubiera cambiado. Se poda por tamaño (FIFO) y se
// reinicia con el proceso, lo cual es seguro: el primer request tras un
// arranque repuebla la entrada.
const HASH_POR_ANIME_MAX = 5000;
const hashUltimoPayload = new Map();

function registrarHash(animeId, hash) {
  hashUltimoPayload.delete(animeId);
  hashUltimoPayload.set(animeId, hash);
  if (hashUltimoPayload.size > HASH_POR_ANIME_MAX) {
    const iter = hashUltimoPayload.keys();
    for (let i = 0; i < hashUltimoPayload.size - HASH_POR_ANIME_MAX; i++) {
      hashUltimoPayload.delete(iter.next().value);
    }
  }
}

// --- Puertos de scripts/anime.js -------------------------------------------

// Equivalente a normalizarDatosAPI(data) del frontend.
function normalizarAnimeApi(data) {
  if (!data) return null;
  return {
    id: data.id || '',
    titulo: data.title || '',
    internalId: data.internalId || '',
    portada: data.cover || '',
    banner: data.banner || '',
    descripcion: data.synopsis || '',
    generos: data.genres || [],
    estado: data.status || null,
    category: data.category || null,
    startDate: data.startDate || null,
    episodios: (data.episodes || []).map(ep => ({ number: ep.number })),
    relacionados: (data.relations || [])
      .filter(ep => ep && ep.slug)
      .map(ep => ({ slug: ep.slug, type: ep.type, startDate: ep.startDate, id: ep.id })) || [],
    type: data.type || null,
    chapter: data.chapter || null,
    url: data.url || null,
    score: data.score || null
  };
}

// Equivalente a compararDatos(a, b) del frontend: compara los campos que
// vienen de la API entre el documento guardado y el nuevo.
function compararDatosApi(guardado, nuevo) {
  const a = guardado || {};
  const b = nuevo || {};
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') {
    return a === b;
  }

  const strEqual = (v1, v2) => {
    const norm = v => (v === null || v === undefined) ? '' : String(v).trim();
    return norm(v1) === norm(v2);
  };

  const camposBasicos = [
    ['titulo', strEqual], ['portada', strEqual], ['banner', strEqual],
    ['descripcion', strEqual], ['estado', strEqual], ['category', strEqual],
    ['startDate', strEqual], ['internalId', strEqual], ['id', strEqual],
    ['score', strEqual]
  ];

  if (camposBasicos.some(([campo, comparar]) => !comparar(a[campo], b[campo]))) {
    return false;
  }

  const generosA = a.generos || [];
  const generosB = b.generos || [];
  if (generosA.length !== generosB.length
      || !generosA.every((g, i) => strEqual(g, generosB[i]))) {
    return false;
  }

  const compararArrays = (arrA, arrB, keys) => {
    if ((arrA?.length || 0) !== (arrB?.length || 0)) return false;
    const normalizar = (obj) => keys.map(k => String(obj?.[k] || '').trim().toLowerCase());
    const aSorted = [...(arrA || [])].sort((x, y) =>
      normalizar(x).join('|').localeCompare(normalizar(y).join('|')));
    const bSorted = [...(arrB || [])].sort((x, y) =>
      normalizar(x).join('|').localeCompare(normalizar(y).join('|')));
    return aSorted.every((item, i) =>
      normalizar(item).join('|') === normalizar(bSorted[i]).join('|'));
  };

  return compararArrays(a.episodios || [], b.episodios || [], ['number'])
    && compararArrays(a.relacionados || [], b.relacionados || [], ['slug', 'type', 'startDate', 'id']);
}

// Equivalente a fusionarEpisodiosConGuardados del frontend.
function fusionarEpisodiosConGuardados(episodiosApi = [], episodiosGuardados = [], esManual = false) {
  const guardadosPorNumero = new Map(
    episodiosGuardados.map(episodio => [String(episodio.number), episodio])
  );

  const fusionados = episodiosApi.map(episodioApi => {
    const guardado = guardadosPorNumero.get(String(episodioApi.number));
    if (!guardado) return episodioApi;

    guardadosPorNumero.delete(String(episodioApi.number));
    return {
      ...guardado,
      ...episodioApi,
      ...(Array.isArray(guardado.servidores) && guardado.servidores.length > 0
        ? { servidores: guardado.servidores }
        : {})
    };
  });

  const extrasManuales = [...guardadosPorNumero.values()].filter(ep =>
    esManual || (Array.isArray(ep.servidores) && ep.servidores.length > 0)
  );

  return [...fusionados, ...extrasManuales];
}

// Equivalente a fusionarDatosApiConFirestore del frontend.
function fusionarAnimeConGuardado(animeApi, datosGuardados = null) {
  const guardados = datosGuardados || {};
  return {
    ...animeApi,
    ...Object.fromEntries(
      Object.entries(guardados).filter(
        ([clave]) => !(clave in animeApi) && clave !== 'fechaGuardado'
      )
    ),
    episodios: fusionarEpisodiosConGuardados(
      animeApi.episodios || [],
      guardados.episodios || [],
      guardados.manual === true
    )
  };
}

// --- Formato mapa de `episodios` ---------------------------------------------

// Clave del episodio dentro del mapa. Debe ser segura para la notación de
// puntos de Firestore (sin '.', '/', '[', etc.). Los números se canonizan
// (5, "5" y "05" → ep_5; 1.5 → ep_1_5) para que el upsert y el endpoint de
// servidores siempre caigan en la misma clave. El campo `number` dentro
// del episodio conserva el valor original para la UI.
function claveEpisodio(number) {
  const vacio = number === null || number === undefined || String(number).trim() === '';
  const n = vacio ? NaN : Number(number);
  const base = Number.isFinite(n) ? String(n) : String(number ?? '').trim();
  return 'ep_' + base.replace(/[^a-zA-Z0-9_-]/g, '_');
}

// Acepta `episodios` como array (formato viejo) o mapa (formato nuevo) y
// devuelve siempre un array ordenado por `number` (los no numéricos van
// al final, ordenados como texto).
function episodiosAArray(episodios) {
  if (Array.isArray(episodios)) return episodios;
  if (!episodios || typeof episodios !== 'object') return [];
  const peso = n => {
    const v = Number(n);
    return Number.isFinite(v) ? v : Number.MAX_SAFE_INTEGER;
  };
  return Object.values(episodios)
    .filter(ep => ep && typeof ep === 'object' && ep.number !== undefined)
    .sort((a, b) => peso(a.number) - peso(b.number)
      || String(a.number).localeCompare(String(b.number)));
}

// Convierte la lista fusionada (array) al formato mapa que se persiste.
// Los episodios sin `number` no se pueden indexar y se descartan.
function episodiosAMapa(episodios) {
  const mapa = {};
  for (const ep of episodiosAArray(episodios)) {
    if (ep && ep.number !== undefined) mapa[claveEpisodio(ep.number)] = ep;
  }
  return mapa;
}

/**
 * Upsert del documento del anime tras una respuesta de /api/anime.
 * Solo escribe si los campos de la API cambiaron o si `episodios` aún
 * está en formato array (migración perezosa a mapa). Conserva `manual`,
 * servidores por episodio y campos TMDB. Devuelve true si escribió.
 */
async function upsertAnimeDesdeApi(animeId, dataApi) {
  const anime = normalizarAnimeApi(dataApi);
  if (!anime || !anime.id || !animeId) return false;

  // Payload idéntico al último procesado: el documento ya refleja estos
  // datos, así que se evita la transacción (y su lectura) por completo.
  const hash = JSON.stringify(anime);
  if (hashUltimoPayload.get(animeId) === hash) return false;

  const ref = docRef(animeId);
  const cambio = await getDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const guardado = snap.exists ? snap.data() : {};
    // La fusión trabaja siempre con arrays: el mapa se aplana antes.
    const guardadoNorm = { ...guardado, episodios: episodiosAArray(guardado.episodios) };
    const fusionado = fusionarAnimeConGuardado(anime, guardadoNorm);

    // El documento también guarda `cover`/`banner` en inglés (los escribe
    // /ver). Se incluyen para que el esquema quede igual que antes.
    fusionado.cover = dataApi.cover || '';
    fusionado.banner = dataApi.banner || fusionado.banner || '';

    // Si los datos no cambiaron y `episodios` ya es mapa, no escribir.
    // Con array (formato viejo) se escribe aunque coincida: es la
    // migración perezosa a mapa.
    if (compararDatosApi(guardadoNorm, fusionado) && !Array.isArray(guardado.episodios)) {
      return false;
    }

    fusionado.episodios = episodiosAMapa(fusionado.episodios);
    tx.set(ref, { ...fusionado, fechaGuardado: FieldValue.serverTimestamp() }, { merge: true });
    return true;
  });

  // Solo se registra el hash cuando la transacción terminó bien: si falló,
  // el próximo request idéntico debe reintentar la escritura.
  registrarHash(animeId, hash);
  return cambio;
}

// --- Puertos de scripts/ver.js ----------------------------------------------

// Equivalente a normalizarServidor del frontend (nombre -> name).
function normalizarServidor(servidor) {
  if (servidor?.name === undefined && servidor?.nombre !== undefined) {
    const { nombre, ...resto } = servidor;
    return { ...resto, name: nombre };
  }
  return servidor;
}

/**
 * Agrega servidores a un episodio en datos-animes/{id}.episodios (mapa).
 * Camino rápido sin lecturas: arrayUnion sobre
 * `episodios.{clave}.servidores` deduplica objetos idénticos y no toca el
 * resto del documento. Si `episodios` todavía es array (documento sin
 * migrar) la notación de puntos falla y se convierte a mapa en una
 * transacción, que además deduplica por url/code como antes.
 * Devuelve el array de episodios solo en el camino de transacción.
 */
async function agregarServidoresEpisodio(animeId, numeroEpisodio, servidoresNuevos) {
  const nuevos = (Array.isArray(servidoresNuevos) ? servidoresNuevos : [])
    .map(normalizarServidor)
    .filter(s => s && (s.url || s.code || s.name));
  if (!animeId || !nuevos.length) return null;

  const clave = claveEpisodio(numeroEpisodio);
  const ref = docRef(animeId);

  try {
    await ref.set({
      [`episodios.${clave}.number`]: numeroEpisodio,
      [`episodios.${clave}.servidores`]: FieldValue.arrayUnion(...nuevos)
    }, { merge: true });
    return null;
  } catch (err) {
    // `episodios` es array o el documento no existe aún: migrar a mapa.
  }

  return getDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const datos = snap.exists ? snap.data() : {};
    const mapa = episodiosAMapa(datos.episodios);
    const ep = mapa[clave] || {};

    const existentes = (Array.isArray(ep.servidores) ? ep.servidores : [])
      .map(normalizarServidor);
    const clavesExistentes = new Set(existentes.map(s => s?.url || s?.code).filter(Boolean));
    const finales = [...existentes];
    nuevos.forEach(servidor => {
      const claveServidor = servidor?.url || servidor?.code;
      if (!claveServidor || !clavesExistentes.has(claveServidor)) {
        finales.push(servidor);
        if (claveServidor) clavesExistentes.add(claveServidor);
      }
    });

    mapa[clave] = { ...ep, number: numeroEpisodio, servidores: finales };
    tx.set(ref, { episodios: mapa }, { merge: true });
    return episodiosAArray(mapa);
  });
}

/**
 * Guarda la asociación TMDB (tmdbId, tmdbSeason, tmdbMediaType) en el doc.
 * Solo escribe los campos recibidos, merge simple.
 */
async function guardarTmdb(animeId, campos) {
  const permitidos = ['tmdbId', 'tmdbSeason', 'tmdbMediaType'];
  const data = {};
  for (const clave of permitidos) {
    if (campos[clave] !== undefined) data[clave] = campos[clave];
  }
  if (!Object.keys(data).length) return false;
  await docRef(animeId).set(data, { merge: true });
  return true;
}

module.exports = {
  upsertAnimeDesdeApi,
  agregarServidoresEpisodio,
  guardarTmdb,
  // exportados para tests
  normalizarAnimeApi,
  fusionarAnimeConGuardado,
  compararDatosApi,
  claveEpisodio,
  episodiosAArray,
  episodiosAMapa
};
