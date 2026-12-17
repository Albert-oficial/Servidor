const express = require('express');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

process.on('unhandledRejection', (err) => console.error('⚠️ Promesa no manejada:', err?.message || err));
process.on('uncaughtException', (err) => console.error('⚠️ Excepción no capturada:', err?.message || err));

const ENLACE_YOUTUBE = /(?:https?:\/\/)?(?:www\.)?(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/)([a-zA-Z0-9_-]{11})/;
const ENLACE_FACEBOOK = /(?:https?:\/\/)?(?:www\.|m\.|web\.)?(?:facebook\.com|fb\.watch)\/[^\s]+/i;
const ENLACE_TIKTOK = /(?:https?:\/\/)?(?:www\.|vm\.|vt\.|m\.)?tiktok\.com\/[^\s]+/i;
const ENLACE_INSTAGRAM = /(?:https?:\/\/)?(?:www\.)?instagram\.com\/(?:reel|reels|p|tv)\/[^\s]+/i;
const PUERTO = process.env.PORT || 3000;
const CLAVE_API = process.env.CLAVE_API || '';

const CARPETA_BIN = path.join(__dirname, 'bin');
const RUTA_YTDLP = fs.existsSync(path.join(CARPETA_BIN, 'yt-dlp')) ? path.join(CARPETA_BIN, 'yt-dlp') : 'yt-dlp';

let RUTA_FFMPEG = null;
try { RUTA_FFMPEG = require('ffmpeg-static'); }
catch (err) { RUTA_FFMPEG = fs.existsSync(path.join(CARPETA_BIN, 'ffmpeg')) ? path.join(CARPETA_BIN, 'ffmpeg') : null; }

const RUTA_COOKIES_YOUTUBE = process.env.RUTA_COOKIES_YOUTUBE || '/etc/secrets/cookies.txt';
const RUTA_COOKIES_FACEBOOK = process.env.RUTA_COOKIES_FACEBOOK || '/etc/secrets/cookies_facebook.txt';
const RUTA_COOKIES_INSTAGRAM = process.env.RUTA_COOKIES_INSTAGRAM || '/etc/secrets/cookies_instagram.txt';
function argsCookies(rutaSecreto) {
  if (!fs.existsSync(rutaSecreto)) return [];
  try {
    const rutaTemp = path.join(__dirname, `cookies_temp_${path.basename(rutaSecreto)}`);
    fs.copyFileSync(rutaSecreto, rutaTemp);
    return ['--cookies', rutaTemp];
  } catch (err) {
    console.log('⚠️ No se pudo preparar cookies:', err.message);
    return [];
  }
}

function extraerEnlaceYoutube(texto) { const m = (texto || '').match(ENLACE_YOUTUBE); return m ? m[0] : null; }
function extraerEnlaceFacebook(texto) { const m = (texto || '').match(ENLACE_FACEBOOK); return m ? m[0] : null; }
function extraerEnlaceTiktok(texto) { const m = (texto || '').match(ENLACE_TIKTOK); return m ? m[0] : null; }
function extraerEnlaceInstagram(texto) { const m = (texto || '').match(ENLACE_INSTAGRAM); return m ? m[0] : null; }
function esProbablementeSlideshowTiktok(url) { return /\/photo\//i.test(url); }

function esErrorDeCookiesVencidas(mensaje) {
  const m = (mensaje || '').toLowerCase();
  return m.includes('sign in to confirm') || m.includes('cookies are no longer valid') || m.includes('provided youtube account cookies');
}
function esErrorDeLimiteDePeticiones(mensaje) {
  const m = (mensaje || '').toLowerCase();
  return m.includes('429') || m.includes('too many requests');
}

let ultimaPeticionYoutube = 0;
const ESPERA_MINIMA_YOUTUBE_MS = 4000;
async function respetarRitmoYoutube() {
  const ahora = Date.now();
  const espera = ultimaPeticionYoutube + ESPERA_MINIMA_YOUTUBE_MS - ahora;
  if (espera > 0) await new Promise(r => setTimeout(r, espera));
  ultimaPeticionYoutube = Date.now();
}

const MAX_TRABAJOS_SIMULTANEOS = 2;
const MAX_EN_ESPERA = 8;
let trabajosActivos = 0;
const colaEspera = [];

function adquirirTurno() {
  return new Promise((resolve, reject) => {
    const intentar = () => {
      if (trabajosActivos < MAX_TRABAJOS_SIMULTANEOS) {
        trabajosActivos++;
        resolve();
      } else if (colaEspera.length < MAX_EN_ESPERA) {
        colaEspera.push(intentar);
      } else {
        reject(new Error('Servidor ocupado ahora mismo, intenta de nuevo en un momento'));
      }
    };
    intentar();
  });
}
function liberarTurno() {
  trabajosActivos--;
  const siguiente = colaEspera.shift();
  if (siguiente) siguiente();
}
async function conTurno(fn) {
  await adquirirTurno();
  try { return await fn(); } finally { liberarTurno(); }
}

async function ejecutarDescarga(args, archivo, timeoutMs) {
  return conTurno(() => new Promise((resolve, reject) => {
    execFile(RUTA_YTDLP, args, { timeout: timeoutMs || 120000 }, (err, stdout, stderr) => {
      if (err) {
        const detalle = String(stderr || err.message || '');
        console.error('❌ yt-dlp stderr:', detalle.slice(0, 500));
        const errorFinal = new Error(detalle || err.message);
        if (esErrorDeCookiesVencidas(detalle)) errorFinal.cookiesVencidas = true;
        if (esErrorDeLimiteDePeticiones(detalle)) errorFinal.limiteDePeticiones = true;
        return reject(errorFinal);
      }
      if (fs.existsSync(archivo) && fs.statSync(archivo).size > 5000) resolve(archivo);
      else reject(new Error('Archivo vacío o no descargado'));
    });
  }));
}

const ESTRATEGIAS_YOUTUBE = [
  { nombre: 'web+cookies', cliente: 'web', usarCookies: true },
  { nombre: 'android', cliente: 'android', usarCookies: false },
  { nombre: 'tv_embedded', cliente: 'tv_embedded', usarCookies: false },
  { nombre: 'ios', cliente: 'ios', usarCookies: false }
];

async function intentarEstrategiasYoutube(construirArgs, archivo, timeoutMs) {
  let ultimoError;
  for (const estrategia of ESTRATEGIAS_YOUTUBE) {
    try {
      await respetarRitmoYoutube();
      const args = construirArgs(estrategia);
      return await ejecutarDescarga(args, archivo, timeoutMs);
    } catch (err) {
      ultimoError = err;
      console.log(`⚠️ Estrategia "${estrategia.nombre}" falló: ${err.message.slice(0, 150)}`);
      if (err.limiteDePeticiones) await new Promise(r => setTimeout(r, 8000));
    }
  }
  throw ultimoError;
}

function mensajeError(err) {
  if (err.cookiesVencidas) return 'Las cookies ya vencieron. Hay que exportar unas nuevas y actualizarlas en Render (Secret File).';
  if (err.limiteDePeticiones) return 'YouTube está limitando las peticiones desde este servidor por ahora (Error 429). Espera unos minutos.';
  return err.message;
}

function limpiarTemporalesViejos() {
  try {
    const ahora = Date.now();
    const archivos = fs.readdirSync(__dirname);
    for (const archivo of archivos) {
      if (/^temp_/.test(archivo) || /^cookies_temp_/.test(archivo)) {
        const ruta = path.join(__dirname, archivo);
        try {
          const stats = fs.statSync(ruta);
          if (ahora - stats.mtimeMs > 10 * 60 * 1000) fs.unlinkSync(ruta);
        } catch (err) {}
      }
    }
  } catch (err) {}
}
limpiarTemporalesViejos();
setInterval(limpiarTemporalesViejos, 5 * 60 * 1000);

async function actualizarYtDlp() {
  return new Promise((resolve) => {
    execFile(RUTA_YTDLP, ['-U'], { timeout: 60000 }, (err, stdout) => {
      if (err) { console.log('⚠️ No se pudo autoactualizar yt-dlp:', err.message); return resolve(false); }
      console.log('✅ yt-dlp autoactualizado:', String(stdout).trim().split('\n').pop());
      resolve(true);
    });
  });
}
setTimeout(actualizarYtDlp, 15000);
setInterval(actualizarYtDlp, 12 * 60 * 60 * 1000);

async function descargarAudioTemp(url) {
  const enlaceLimpio = extraerEnlaceYoutube(url);
  if (!enlaceLimpio) throw new Error('Enlace de YouTube no válido');
  const id = enlaceLimpio.match(ENLACE_YOUTUBE)[1];
  const archivo = path.join(__dirname, `temp_${id}_${Date.now()}.m4a`);
  const construirArgs = (estrategia) => [
    '-f', 'bestaudio/best', '-x', '--audio-format', 'm4a',
    '--no-playlist', '--retries', '5', '--socket-timeout', '30', '--no-check-certificates',
    '--extractor-args', `youtube:player_client=${estrategia.cliente}`,
    ...(estrategia.usarCookies ? argsCookies(RUTA_COOKIES_YOUTUBE) : []),
    ...(RUTA_FFMPEG ? ['--ffmpeg-location', RUTA_FFMPEG] : []),
    '-o', archivo, enlaceLimpio
  ];
  return intentarEstrategiasYoutube(construirArgs, archivo, 120000);
}

const DURACION_MAXIMA_VIDEO_SEGUNDOS = 20 * 60;

async function obtenerDuracionYoutube(url) {
  for (const estrategia of [ESTRATEGIAS_YOUTUBE[0], ESTRATEGIAS_YOUTUBE[1]]) {
    try {
      await respetarRitmoYoutube();
      const segundos = await new Promise((resolve, reject) => {
        const args = [
          '--no-warnings', '--extractor-args', `youtube:player_client=${estrategia.cliente}`,
          ...(estrategia.usarCookies ? argsCookies(RUTA_COOKIES_YOUTUBE) : []),
          '--print', 'duration', url
        ];
        execFile(RUTA_YTDLP, args, { timeout: 30000 }, (err, stdout) => {
          if (err) return reject(err);
          const s = parseInt(String(stdout).trim(), 10);
          if (isNaN(s)) return reject(new Error('No se pudo leer la duración'));
          resolve(s);
        });
      });
      return segundos;
    } catch (err) {
      console.log(`⚠️ No se pudo leer duración con "${estrategia.nombre}":`, err.message.slice(0, 120));
    }
  }
  return null;
}

async function descargarVideoYoutubeTemp(url) {
  const enlaceLimpio = extraerEnlaceYoutube(url);
  if (!enlaceLimpio) throw new Error('Enlace de YouTube no válido');
  const duracion = await obtenerDuracionYoutube(enlaceLimpio);
  if (duracion && duracion > DURACION_MAXIMA_VIDEO_SEGUNDOS) {
    throw new Error(`El video dura más de ${Math.round(DURACION_MAXIMA_VIDEO_SEGUNDOS / 60)} minutos, no lo puedo descargar por ahora.`);
  }
  const id = enlaceLimpio.match(ENLACE_YOUTUBE)[1];
  const archivo = path.join(__dirname, `temp_video_${id}_${Date.now()}.mp4`);
  const construirArgs = (estrategia) => [
    '-f', 'bv*[height<=720]+ba/best[height<=720]/best',
    '--no-playlist', '--retries', '5', '--socket-timeout', '30',
    '--no-check-certificates', '--merge-output-format', 'mp4',
    '--extractor-args', `youtube:player_client=${estrategia.cliente}`,
    ...(estrategia.usarCookies ? argsCookies(RUTA_COOKIES_YOUTUBE) : []),
    ...(RUTA_FFMPEG ? ['--ffmpeg-location', RUTA_FFMPEG] : []),
    '-o', archivo, enlaceLimpio
  ];
  return intentarEstrategiasYoutube(construirArgs, archivo, 240000);
}

async function conReintentos(fn, intentos = 2) {
  let ultimoError;
  for (let i = 1; i <= intentos; i++) {
    try { return await fn(); }
    catch (err) {
      ultimoError = err;
      console.log(`⚠️ Intento ${i}/${intentos} falló, ${i < intentos ? 'reintentando...' : 'sin más intentos.'}`, err.message.slice(0, 150));
      if (i < intentos) await new Promise(r => setTimeout(r, 3000));
    }
  }
  throw ultimoError;
}

async function descargarFacebookTemp(url, tipo) {
  const enlaceLimpio = extraerEnlaceFacebook(url);
  if (!enlaceLimpio) throw new Error('Enlace de Facebook no válido');
  const idTemp = Date.now();
  if (tipo === 'audio') {
    const archivo = path.join(__dirname, `temp_fbaudio_${idTemp}.m4a`);
    const args = [
      '-f', 'bestaudio/best', '-x', '--audio-format', 'm4a',
      '--no-playlist', '--retries', '5', '--socket-timeout', '30', '--no-check-certificates',
      ...argsCookies(RUTA_COOKIES_FACEBOOK),
      ...(RUTA_FFMPEG ? ['--ffmpeg-location', RUTA_FFMPEG] : []),
      '-o', archivo, enlaceLimpio
    ];
    return { archivo: await ejecutarDescarga(args, archivo, 120000), tipo: 'audio' };
  }
  const archivo = path.join(__dirname, `temp_fbvideo_${idTemp}.mp4`);
  const args = [
    '-f', 'mp4/best', '--no-playlist', '--retries', '5', '--socket-timeout', '30',
    '--no-check-certificates', '--merge-output-format', 'mp4',
    ...argsCookies(RUTA_COOKIES_FACEBOOK),
    ...(RUTA_FFMPEG ? ['--ffmpeg-location', RUTA_FFMPEG] : []),
    '-o', archivo, enlaceLimpio
  ];
  return { archivo: await ejecutarDescarga(args, archivo, 180000), tipo: 'video' };
}

async function descargarVideoInstagramTemp(url) {
  const enlaceLimpio = extraerEnlaceInstagram(url);
  if (!enlaceLimpio) throw new Error('Enlace de Instagram no válido');
  const archivo = path.join(__dirname, `temp_instagram_${Date.now()}.mp4`);
  const args = [
    '-f', 'mp4/best', '--no-playlist', '--retries', '5', '--socket-timeout', '30',
    '--no-check-certificates', '--merge-output-format', 'mp4',
    ...argsCookies(RUTA_COOKIES_INSTAGRAM),
    ...(RUTA_FFMPEG ? ['--ffmpeg-location', RUTA_FFMPEG] : []),
    '-o', archivo, enlaceLimpio
  ];
  return ejecutarDescarga(args, archivo, 180000);
}

async function descargarVideoTiktokYtDlp(url) {
  const archivo = path.join(__dirname, `temp_tiktok_${Date.now()}.mp4`);
  const args = [
    '-f', 'mp4/best', '--no-playlist', '--retries', '5', '--socket-timeout', '30',
    '--no-check-certificates',
    ...(RUTA_FFMPEG ? ['--ffmpeg-location', RUTA_FFMPEG] : []),
    '-o', archivo, url
  ];
  return ejecutarDescarga(args, archivo, 120000);
}
async function descargarAudioTiktokYtDlp(url) {
  const archivo = path.join(__dirname, `temp_tiktok_audio_${Date.now()}.m4a`);
  const args = [
    '-f', 'bestaudio/best', '-x', '--audio-format', 'm4a',
    '--no-playlist', '--retries', '5', '--socket-timeout', '30', '--no-check-certificates',
    ...(RUTA_FFMPEG ? ['--ffmpeg-location', RUTA_FFMPEG] : []),
    '-o', archivo, url
  ];
  return ejecutarDescarga(args, archivo, 120000);
}
async function consultarTikwm(url) {
  const apiUrl = `https://www.tikwm.com/api/?url=${encodeURIComponent(url)}&hd=1`;
  const res = await fetch(apiUrl);
  if (!res.ok) throw new Error(`API de respaldo respondió ${res.status}`);
  const data = await res.json();
  if (data?.code !== 0 || !data?.data) throw new Error(data?.msg || 'La API de respaldo no devolvió datos válidos');
  return data.data;
}

async function descargarArchivoTemp(url, extension) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`No se pudo descargar el archivo (${res.status})`);
  const buffer = Buffer.from(await res.arrayBuffer());
  const ruta = path.join(__dirname, `temp_dl_${Date.now()}_${Math.random().toString(36).slice(2)}.${extension}`);
  fs.writeFileSync(ruta, buffer);
  return ruta;
}

async function convertirFotoAVideo(rutaImagen, rutaAudio, rutaSalida) {
  const rutaFfmpeg = RUTA_FFMPEG || 'ffmpeg';
  const args = [
    '-y', '-loop', '1', '-i', rutaImagen, '-i', rutaAudio,
    '-c:v', 'libx264', '-tune', 'stillimage', '-c:a', 'aac', '-b:a', '192k',
    '-pix_fmt', 'yuv420p', '-shortest', rutaSalida
  ];
  return conTurno(() => new Promise((resolve, reject) => {
    execFile(rutaFfmpeg, args, { timeout: 60000 }, (err) => {
      if (err) return reject(err);
      if (fs.existsSync(rutaSalida) && fs.statSync(rutaSalida).size > 1000) resolve(rutaSalida);
      else reject(new Error('No se pudo generar el video a partir de la foto'));
    });
  }));
}

async function responderFotosTiktok(data, res) {
  const imagenes = data.images;
  let audioUrl = data.music || null;
  if (audioUrl && audioUrl.startsWith('/')) audioUrl = `https://www.tikwm.com${audioUrl}`;

  if (imagenes.length > 1 || !audioUrl) {
    return res.json({ tipo: 'slideshow', imagenes, audio: audioUrl, titulo: data.title || null });
  }

  let rutaImagen = null, rutaAudio = null, rutaVideo = null;
  try {
    rutaImagen = await descargarArchivoTemp(imagenes[0], 'jpg');
    rutaAudio = await descargarArchivoTemp(audioUrl, 'm4a');
    rutaVideo = path.join(__dirname, `temp_tiktok_foto_video_${Date.now()}.mp4`);
    await convertirFotoAVideo(rutaImagen, rutaAudio, rutaVideo);
    res.setHeader('Content-Type', 'video/mp4');
    return res.sendFile(rutaVideo, () => {
      [rutaImagen, rutaAudio, rutaVideo].forEach(r => { if (r && fs.existsSync(r)) fs.unlink(r, () => {}); });
    });
  } catch (err) {
    console.log('⚠️ No se pudo convertir la foto en video, mando el enlace directo:', err.message);
    [rutaImagen, rutaAudio, rutaVideo].forEach(r => { if (r && fs.existsSync(r)) fs.unlink(r, () => {}); });
    return res.json({ tipo: 'slideshow', imagenes, audio: audioUrl, titulo: data.title || null });
  }
}

const app = express();
app.set('trust proxy', true);

app.use((req, res, next) => {
  if (req.headers['x-forwarded-proto'] && req.headers['x-forwarded-proto'] !== 'https') {
    return res.redirect(301, `https://${req.headers.host}${req.originalUrl}`);
  }
  next();
});

const LIMITE_PETICIONES_POR_MINUTO = 20;
const historialPeticiones = new Map();
app.use((req, res, next) => {
  const clave = req.query.clave || req.ip;
  const ahora = Date.now();
  const ventana = 60 * 1000;
  const lista = (historialPeticiones.get(clave) || []).filter(t => ahora - t < ventana);
  if (lista.length >= LIMITE_PETICIONES_POR_MINUTO) {
    return res.status(429).json({ error: 'Demasiadas peticiones seguidas, espera un momento.' });
  }
  lista.push(ahora);
  historialPeticiones.set(clave, lista);
  next();
});

// Búsqueda por nombre (o datos de un enlace): devuelve título, canal, duración y miniatura.
app.get('/buscar', async (req, res) => {
  if (CLAVE_API && req.query.clave !== CLAVE_API) return res.status(401).json({ error: 'No autorizado' });
  const q = String(req.query.q || '').trim().slice(0, 200);
  if (!q) return res.status(400).json({ error: 'Falta el nombre a buscar' });
  const enlace = extraerEnlaceYoutube(q);
  const objetivo = enlace ? `https://youtu.be/${enlace.match(ENLACE_YOUTUBE)[1]}` : `ytsearch1:${q}`;
  try {
    await respetarRitmoYoutube();
    const salida = await conTurno(() => new Promise((resolve, reject) => {
      execFile(RUTA_YTDLP, ['--dump-single-json', '--flat-playlist', '--no-warnings', '--no-playlist', '--', objetivo],
        { timeout: 45000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => err ? reject(new Error(stderr || err.message)) : resolve(stdout));
    }));
    const datos = JSON.parse(salida);
    const v = datos.entries ? datos.entries[0] : datos;
    if (!v || !v.id) return res.status(404).json({ error: 'No encontré resultados' });
    res.json({
      id: v.id, titulo: v.title || 'Sin título', canal: v.channel || v.uploader || 'Desconocido',
      duracion: Math.round(v.duration || 0), url: `https://youtu.be/${v.id}`,
      miniatura: `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`
    });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo buscar', detalle: err.message.slice(0, 200) });
  }
});

app.get('/audio', async (req, res) => {
  if (CLAVE_API && req.query.clave !== CLAVE_API) return res.status(401).json({ error: 'No autorizado' });
  const url = req.query.url;
  if (!url || !ENLACE_YOUTUBE.test(url)) return res.status(400).json({ error: 'Enlace de YouTube no válido' });
  let archivo = null;
  try {
    archivo = await descargarAudioTemp(url);
    res.setHeader('Content-Type', 'audio/mp4');
    res.sendFile(archivo, () => { if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {}); });
  } catch (err) {
    if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {});
    res.status(500).json({ error: 'No se pudo descargar el audio', detalle: mensajeError(err) });
  }
});

app.get('/video', async (req, res) => {
  if (CLAVE_API && req.query.clave !== CLAVE_API) return res.status(401).json({ error: 'No autorizado' });
  const url = req.query.url;
  if (!url || !ENLACE_YOUTUBE.test(url)) return res.status(400).json({ error: 'Enlace de YouTube no válido' });
  let archivo = null;
  try {
    archivo = await descargarVideoYoutubeTemp(url);
    res.setHeader('Content-Type', 'video/mp4');
    res.sendFile(archivo, () => { if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {}); });
  } catch (err) {
    if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {});
    res.status(500).json({ error: 'No se pudo descargar el video', detalle: mensajeError(err) });
  }
});

app.get('/facebook', async (req, res) => {
  if (CLAVE_API && req.query.clave !== CLAVE_API) return res.status(401).json({ error: 'No autorizado' });
  const url = req.query.url;
  const tipo = (req.query.tipo || 'video').toLowerCase() === 'audio' ? 'audio' : 'video';
  if (!url || !ENLACE_FACEBOOK.test(url)) return res.status(400).json({ error: 'Enlace de Facebook no válido' });
  let archivo = null;
  try {
    const resultado = await conReintentos(() => descargarFacebookTemp(url, tipo));
    archivo = resultado.archivo;
    res.setHeader('Content-Type', resultado.tipo === 'audio' ? 'audio/mp4' : 'video/mp4');
    res.sendFile(archivo, () => { if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {}); });
  } catch (err) {
    if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {});
    res.status(500).json({ error: 'No se pudo descargar de Facebook', detalle: mensajeError(err) });
  }
});

app.get('/instagram', async (req, res) => {
  if (CLAVE_API && req.query.clave !== CLAVE_API) return res.status(401).json({ error: 'No autorizado' });
  const url = req.query.url;
  if (!url || !ENLACE_INSTAGRAM.test(url)) return res.status(400).json({ error: 'Enlace de Instagram no válido' });
  let archivo = null;
  try {
    archivo = await conReintentos(() => descargarVideoInstagramTemp(url));
    res.setHeader('Content-Type', 'video/mp4');
    res.sendFile(archivo, () => { if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {}); });
  } catch (err) {
    if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {});
    res.status(500).json({ error: 'No se pudo descargar de Instagram', detalle: mensajeError(err) });
  }
});

app.get('/tiktok', async (req, res) => {
  if (CLAVE_API && req.query.clave !== CLAVE_API) return res.status(401).json({ error: 'No autorizado' });
  const url = req.query.url;
  const tipo = (req.query.tipo || 'video').toLowerCase();
  const enlaceLimpio = extraerEnlaceTiktok(url);
  if (!enlaceLimpio) return res.status(400).json({ error: 'Enlace de TikTok no válido' });

  if (esProbablementeSlideshowTiktok(enlaceLimpio) || tipo === 'foto' || tipo === 'fotos') {
    try {
      const data = await consultarTikwm(enlaceLimpio);
      if (Array.isArray(data.images) && data.images.length) return await responderFotosTiktok(data, res);
      throw new Error('No se encontraron imágenes en esa publicación');
    } catch (err) {
      return res.status(500).json({ error: 'No se pudo obtener la publicación de fotos', detalle: err.message });
    }
  }

  if (tipo === 'audio') {
    let archivo = null;
    try {
      archivo = await conReintentos(() => descargarAudioTiktokYtDlp(enlaceLimpio));
      res.setHeader('Content-Type', 'audio/mp4');
      return res.sendFile(archivo, () => { if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {}); });
    } catch (err) {
      if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {});
      try {
        const data = await consultarTikwm(enlaceLimpio);
        let audioUrl = data.music || null;
        if (audioUrl && audioUrl.startsWith('/')) audioUrl = `https://www.tikwm.com${audioUrl}`;
        if (audioUrl) return res.json({ tipo: 'url_audio', url: audioUrl, titulo: data.title || null });
        throw new Error('La API de respaldo tampoco devolvió audio');
      } catch (err2) {
        return res.status(500).json({ error: 'No se pudo descargar el audio de TikTok', detalle: err2.message });
      }
    }
  }

  let archivo = null;
  try {
    archivo = await conReintentos(() => descargarVideoTiktokYtDlp(enlaceLimpio));
    res.setHeader('Content-Type', 'video/mp4');
    return res.sendFile(archivo, () => { if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {}); });
  } catch (err) {
    if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {});
    try {
      const data = await consultarTikwm(enlaceLimpio);
      if (Array.isArray(data.images) && data.images.length) return await responderFotosTiktok(data, res);
      const enlaceVideo = data.play ? (data.play.startsWith('http') ? data.play : `https://www.tikwm.com${data.play}`) : null;
      if (enlaceVideo) return res.json({ tipo: 'url_video', url: enlaceVideo, titulo: data.title || null });
      throw new Error('La API de respaldo no devolvió ni video ni imágenes');
    } catch (err2) {
      return res.status(500).json({ error: 'No se pudo descargar el video de TikTok', detalle: err2.message });
    }
  }
});

app.get('/estado', (req, res) => {
  res.json({
    trabajosActivos, enEspera: colaEspera.length, maxSimultaneos: MAX_TRABAJOS_SIMULTANEOS,
    cookiesYoutube: fs.existsSync(RUTA_COOKIES_YOUTUBE),
    cookiesFacebook: fs.existsSync(RUTA_COOKIES_FACEBOOK),
    cookiesInstagram: fs.existsSync(RUTA_COOKIES_INSTAGRAM)
  });
});

app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<title>Panel · Servicio de descargas</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Orbitron:wght@600;800&family=Space+Mono&display=swap" rel="stylesheet">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: radial-gradient(circle at 15% 0%, #0b1c2e 0%, #050b12 55%, #000 100%); color: #dff3ff; font-family: 'Space Mono', monospace; min-height: 100vh; padding: 40px 18px 60px; }
  .envoltorio { max-width: 820px; margin: 0 auto; }
  h1 { font-family: 'Orbitron', sans-serif; font-size: 30px; letter-spacing: 4px; background: linear-gradient(90deg,#37e6ff,#7b6bff,#37e6ff); background-size: 250% auto; -webkit-background-clip: text; background-clip: text; color: transparent; animation: brillo 6s linear infinite; }
  @keyframes brillo { to { background-position: 250% center; } }
  .sub { color: #7fa9c4; font-size: 12px; letter-spacing: 2px; margin: 6px 0 28px; text-transform: uppercase; }
  .badge { display: inline-flex; align-items: center; gap: 8px; padding: 8px 18px; border-radius: 24px; font-size: 12px; font-weight: 700; letter-spacing: 1px; margin-bottom: 28px; }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: #38ffb0; box-shadow: 0 0 8px #38ffb0; animation: pulso 1.4s infinite; }
  @keyframes pulso { 0%,100% { opacity: 1; } 50% { opacity: 0.3; } }
  .online { background: rgba(56,255,176,0.08); border: 1px solid #38ffb0; color: #38ffb0; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px,1fr)); gap: 14px; margin-bottom: 30px; }
  .card { background: linear-gradient(160deg, rgba(20,35,55,0.85), rgba(6,12,20,0.9)); border: 1px solid rgba(60,150,220,0.25); border-radius: 12px; padding: 16px; text-align: center; }
  .card .valor { font-family: 'Orbitron', sans-serif; font-size: 22px; color: #dff3ff; }
  .card .etiqueta { font-size: 10px; color: #7fa9c4; margin-top: 6px; text-transform: uppercase; letter-spacing: 1px; }
  .seccion { font-family: 'Orbitron', sans-serif; font-size: 13px; letter-spacing: 2px; color: #7b6bff; text-transform: uppercase; margin: 26px 0 12px; }
  .ep { background: rgba(15,25,40,0.7); border: 1px solid rgba(60,150,220,0.2); border-radius: 10px; padding: 14px 16px; margin-bottom: 10px; }
  .ep code { color: #37e6ff; font-size: 13px; }
  .ep p { color: #9db9cd; font-size: 12px; margin-top: 6px; }
  .estado-cookie { display: inline-block; margin-right: 14px; font-size: 11px; }
  .ok { color: #38ffb0; } .falta { color: #ff5c7a; }
</style>
</head>
<body>
  <div class="envoltorio">
    <h1>SERVICIO DE DESCARGAS</h1>
    <div class="sub">YouTube · TikTok · Facebook · Instagram</div>
    <div id="badge" class="badge online"><div class="dot"></div>CONECTADO</div>

    <div class="grid">
      <div class="card"><div class="valor" id="activos">0</div><div class="etiqueta">Activos</div></div>
      <div class="card"><div class="valor" id="espera">0</div><div class="etiqueta">En espera</div></div>
      <div class="card"><div class="valor" id="maximo">0</div><div class="etiqueta">Máx. simultáneos</div></div>
    </div>

    <div class="seccion">Cookies configuradas</div>
    <div class="ep">
      <span class="estado-cookie" id="ck-youtube">YouTube: ...</span>
      <span class="estado-cookie" id="ck-facebook">Facebook: ...</span>
      <span class="estado-cookie" id="ck-instagram">Instagram: ...</span>
    </div>

    <div class="seccion">Endpoints disponibles</div>
    <div class="ep"><code>/buscar?q=&lt;nombre&gt;&clave=...</code><p>Buscar en YouTube por nombre</p></div>
    <div class="ep"><code>/audio?url=&lt;youtube&gt;&clave=...</code><p>Audio de YouTube (m4a)</p></div>
    <div class="ep"><code>/video?url=&lt;youtube&gt;&clave=...</code><p>Video de YouTube, máx. 20 min</p></div>
    <div class="ep"><code>/facebook?url=&lt;facebook&gt;&tipo=video|audio&clave=...</code><p>Video o audio de Facebook</p></div>
    <div class="ep"><code>/instagram?url=&lt;instagram&gt;&clave=...</code><p>Video/Reel de Instagram</p></div>
    <div class="ep"><code>/tiktok?url=&lt;tiktok&gt;&tipo=video|audio|foto&clave=...</code><p>Video, audio, o fotos de TikTok (una sola foto se convierte en video con su audio automáticamente)</p></div>
    <div class="ep"><code>/estado</code><p>Este panel, en formato JSON</p></div>
  </div>
  <script>
    async function actualizar() {
      try {
        const r = await fetch('/estado');
        const d = await r.json();
        document.getElementById('activos').textContent = d.trabajosActivos;
        document.getElementById('espera').textContent = d.enEspera;
        document.getElementById('maximo').textContent = d.maxSimultaneos;
        document.getElementById('ck-youtube').innerHTML = 'YouTube: ' + (d.cookiesYoutube ? '<span class="ok">OK</span>' : '<span class="falta">falta</span>');
        document.getElementById('ck-facebook').innerHTML = 'Facebook: ' + (d.cookiesFacebook ? '<span class="ok">OK</span>' : '<span class="falta">falta</span>');
        document.getElementById('ck-instagram').innerHTML = 'Instagram: ' + (d.cookiesInstagram ? '<span class="ok">OK</span>' : '<span class="falta">falta</span>');
      } catch (err) {}
    }
    setInterval(actualizar, 4000);
    actualizar();
  </script>
</body>
</html>`);
});

app.listen(PUERTO, () => console.log(`🌐 Descargador activo en el puerto ${PUERTO}`));

