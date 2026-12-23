require('dotenv').config();

const express = require('express');
const cors = require('cors');
const { cert, getApps, initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getDatabase } = require('firebase-admin/database');
const { getMessaging } = require('firebase-admin/messaging');
const { getFirestore } = require('firebase-admin/firestore');
const app = express();
const animeav1 = require('./sources/animeav1');
const animesFirestore = require('./sources/firestore-animes');

app.use(cors());
app.use(express.json());

let firebaseApp;

function getFirebaseApp() {
  if (!firebaseApp) {
    firebaseApp = getApps()[0] || initializeApp({
      credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
      databaseURL: process.env.FIREBASE_DATABASE_URL
    });
  }
  return firebaseApp;
}

// Middleware de autenticación Firebase (Bearer ID token), reutilizable.
async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!idToken) return res.status(401).json({ error: 'No autorizado' });
    const decoded = await getAuth(getFirebaseApp()).verifyIdToken(idToken);
    req.uid = decoded.uid;
    next();
  } catch (err) {
    res.status(401).json({ error: 'No autorizado' });
  }
}

app.post('/api/notificar', async (req, res) => {
  try {
    const authHeader = req.headers.authorization || '';
    const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!idToken) return res.status(401).json({ error: 'No autorizado' });

    const firebaseApp = getFirebaseApp();
    const decoded = await getAuth(firebaseApp).verifyIdToken(idToken);
    const remitenteUid = decoded.uid;
    const { paraUid, remitenteNombre, remitenteFoto, cuerpo, convId, url,
      animeId, animeTitulo, animeCapitulo, animePortada } = req.body || {};

    if (!paraUid || paraUid === remitenteUid) {
      return res.status(400).json({ error: 'Destinatario inválido' });
    }

    const snap = await getDatabase(firebaseApp).ref(`tokens/${paraUid}`).get();
    if (!snap.exists()) return res.json({ enviados: 0 });

    const tokens = Object.keys(snap.val());
    if (!tokens.length) return res.json({ enviados: 0 });

    const respuesta = await getMessaging(firebaseApp).sendEachForMulticast({
      tokens,
      data: {
        titulo: String(remitenteNombre || 'Nuevo mensaje'),
        cuerpo: String(cuerpo || 'Te envió un mensaje').slice(0, 140),
        icono: String(remitenteFoto || '/icons/icon-192.png'),
        convId: String(convId || ''),
        url: String(url || `/?amigos&amigo=${encodeURIComponent(remitenteUid)}`),
        animeId: String(animeId || ''),
        animeTitulo: String(animeTitulo || ''),
        animeCapitulo: String(animeCapitulo || ''),
        animePortada: String(animePortada || '')
      },
      webpush: {
        headers: { Urgency: 'high' }
      }
    });

    const invalidos = {};
    respuesta.responses.forEach((r, idx) => {
      const code = r.error?.code;
      if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token') {
        invalidos[tokens[idx]] = null;
      }
    });
    if (Object.keys(invalidos).length) {
      await getDatabase(firebaseApp).ref(`tokens/${paraUid}`).update(invalidos);
    }

    res.json({ enviados: respuesta.successCount });
  } catch (err) {
    console.error('Error enviando push:', err);
    res.status(500).json({ error: 'Error interno' });
  }
});

// Últimos capítulos
app.get('/api/latest', async (req, res) => {
  try {
    const data = await animeav1.getLatestEpisodes();
    res.json(data);
  } catch (error) {
    console.error('Error en /api/latest:', error);
    res.status(500).json({ error: error.message });
  }
});

// Buscar anime
app.get('/api/search', async (req, res) => {
  const query = req.query.q;

  try {
    const data = await animeav1.search(query);
    res.json(data);
  } catch (error) {
    console.error('Error en /api/search:', error);
    res.status(500).json({ error: error.message });
  }
});

// Navegar por animes
app.get('/api/browse', async (req, res) => {
  const params = req.url.split('?')[1];

  try {
    const data = await animeav1.browse(params);
    res.json(data);
  } catch (error) {
    console.error('Error en /api/browse:', error);
    res.status(500).json({ error: error.message });
  }
});

// Detalles de anime. No toca Firestore: el frontend compara el doc que ya
// leyó con esta respuesta y avisa con POST /api/anime/guardar si hay cambios.
app.get('/api/anime', async (req, res) => {
  const id = req.query.id;

  if (!id) {
    return res.status(400).json({ message: 'El ID del anime es requerido' });
  }

  try {
    const data = await animeav1.getAnimeDetails(id);
    res.json(data);
  } catch (error) {
    console.error('Error en /api/anime:', error);
    res.status(500).json({ error: error.message });
  }
});

// El frontend detectó que datos-animes/{id} difiere de la API y pide la
// sincronización. El backend re-consulta la fuente y hace el upsert en
// segundo plano: el cliente no puede falsificar el contenido porque los
// datos siempre salen de animeav1, nunca del body del request.
// Cooldown por anime para que un cliente en bucle no dispare scraping
// infinito de la fuente.
const COOLDOWN_GUARDAR_MS = 60 * 1000;
const ultimoGuardarAnime = new Map();

app.post('/api/anime/guardar', (req, res) => {
  const { id } = req.body || {};
  if (!id) return res.status(400).json({ error: 'ID de anime requerido' });

  const ahora = Date.now();
  const ultimo = ultimoGuardarAnime.get(id) || 0;
  if (ahora - ultimo < COOLDOWN_GUARDAR_MS) {
    return res.json({ ok: true, omitido: 'cooldown' });
  }
  ultimoGuardarAnime.set(id, ahora);
  if (ultimoGuardarAnime.size > 5000) ultimoGuardarAnime.clear();

  res.json({ ok: true });

  animeav1.getAnimeDetails(id)
    .then(data => animesFirestore.upsertAnimeDesdeApi(id, data))
    .then(cambio => { if (cambio) console.log(`[firestore] datos-animes/${id} actualizado`); })
    .catch(err => console.error(`[firestore] Error guardando anime ${id}:`, err.message));
});

// Unir servidores de un episodio en datos-animes (requiere sesión)
app.post('/api/anime/servidores', requireAuth, async (req, res) => {
  const { animeId, number, servidores } = req.body || {};
  if (!animeId || number === undefined || number === null || !Array.isArray(servidores)) {
    return res.status(400).json({ error: 'Datos inválidos' });
  }
  try {
    const episodios = await animesFirestore.agregarServidoresEpisodio(animeId, number, servidores);
    res.json({ ok: true, episodios });
  } catch (error) {
    console.error('Error en /api/anime/servidores:', error);
    res.status(500).json({ error: 'Error interno', detalle: error.message });
  }
});

// Guardar asociación TMDB de un anime (requiere sesión)
app.post('/api/anime/tmdb', requireAuth, async (req, res) => {
  const { id, tmdbId, tmdbSeason, tmdbMediaType } = req.body || {};
  if (!id) return res.status(400).json({ error: 'ID de anime requerido' });
  try {
    const ok = await animesFirestore.guardarTmdb(id, { tmdbId, tmdbSeason, tmdbMediaType });
    res.json({ ok });
  } catch (error) {
    console.error('Error en /api/anime/tmdb:', error);
    res.status(500).json({ error: 'Error interno' });
  }
});


// Obtener los enlaces de video de un episodio
app.get('/api/episode', async (req, res) => {
  const animeid = req.query.animeid;
  const cap = req.query.cap;

  if (!animeid || !cap) {
    return res.status(400).json({ error: 'Faltan los parámetros animeid y/o cap' });
  }

  const url = `https://animeav1.com/media/${animeid}/${cap}`;

  try {
    const data = await animeav1.getEpisodeLinks(url);
    res.json(data);
  } catch (error) {
    console.error('Error en /api/episode:', error);
    res.status(500).json({ error: error.message });
  }
});

// obtener los animes por horarios
app.get('/api/schedule', async (req, res) => {
  try {
    const data = await animeav1.getSchedule();
    res.json(data);
  } catch (error) {
    console.error('Error en /api/schedule:', error);
    res.status(500).json({ error: error.message });
  }
});

// Sincronización periódica con Firestore: el backend es el único que escribe
// en las colecciones públicas de datos. Antes de escribir se lee el documento
// y solo se actualiza si el contenido realmente cambió.
const SYNC_INTERVAL_MS = 30 * 60 * 1000;
const NOTICIAS_API_URL = process.env.NOTICIAS_API_URL
  || 'https://backend-noticias-anime.onrender.com/api/noticias';

function normalizar(valor) {
  if (valor === null || typeof valor !== 'object') return valor;
  if (Array.isArray(valor)) return valor.map(normalizar);
  return Object.keys(valor).sort().reduce((res, key) => ({
    ...res,
    [key]: normalizar(valor[key])
  }), {});
}

function extraerListaNoticias(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  if (Array.isArray(payload.noticias)) return payload.noticias;
  if (Array.isArray(payload.data)) return payload.data;
  if (Array.isArray(payload.items)) return payload.items;
  return [];
}

async function escribirSiCambio(ref, itemsNuevos, campo, docData) {
  const snap = await ref.get();
  const actuales = snap.exists ? (snap.data()[campo] ?? []) : null;
  if (actuales !== null
      && JSON.stringify(normalizar(actuales)) === JSON.stringify(normalizar(itemsNuevos))) {
    return false;
  }
  await ref.set(docData);
  return true;
}

async function sincronizarUltimosCapitulos() {
  const items = await animeav1.getLatestEpisodes();
  if (!Array.isArray(items) || !items.length) return;

  const ref = getFirestore(getFirebaseApp())
    .collection('ultimos-capitulos').doc('ultimosCapitulos');
  const cambio = await escribirSiCambio(
    ref, items, 'items',
    { items, lastUpdated: new Date().toISOString() }
  );
  if (cambio) console.log('[sync] ultimos-capitulos actualizado');
}

async function sincronizarNoticias() {
  const res = await fetch(NOTICIAS_API_URL);
  if (!res.ok) throw new Error(`API noticias ${res.status}`);
  const noticias = extraerListaNoticias(await res.json().catch(() => null));
  if (!noticias.length) return;

  const ref = getFirestore(getFirebaseApp())
    .collection('noticias').doc('noticias');
  const cambio = await escribirSiCambio(
    ref, noticias, 'noticias',
    { noticias, lastUpdated: new Date().toISOString() }
  );
  if (cambio) console.log('[sync] noticias actualizado');
}

async function sincronizarTodo() {
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) return;
  try {
    await sincronizarUltimosCapitulos();
  } catch (err) {
    console.error('[sync] Error ultimos-capitulos:', err.message);
  }
  try {
    await sincronizarNoticias();
  } catch (err) {
    console.error('[sync] Error noticias:', err.message);
  }
}

// Iniciar servidor
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`Servidor en http://localhost:${PORT}`));

// Primera sincronización al arrancar y luego cada 30 minutos
setTimeout(sincronizarTodo, 10000);
setInterval(sincronizarTodo, SYNC_INTERVAL_MS);