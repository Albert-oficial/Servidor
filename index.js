const express = require('express');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

process.on('unhandledRejection', (err) => console.error('⚠️ Promesa no manejada:', err?.message || err));
process.on('uncaughtException', (err) => console.error('⚠️ Excepción no capturada:', err?.message || err));

const ENLACE_YOUTUBE = /(?:https?:\/\/)?(?:www\.)?(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/)([a-zA-Z0-9_-]{11})/;
const ENLACE_FACEBOOK = /(?:https?:\/\/)?(?:www\.|m\.|web\.)?(?:facebook\.com|fb\.watch)\/[^\s]+/i;
// ── NUEVO: Instagram (reels, posts de video, TV) ────────────────────────────
const ENLACE_INSTAGRAM = /(?:https?:\/\/)?(?:www\.)?instagram\.com\/(?:reel|reels|p|tv)\/[^\s?]+/i;

const PUERTO = process.env.PORT || 3000;
const CLAVE_API = process.env.CLAVE_API || '';

const CARPETA_BIN = path.join(__dirname, 'bin');
const RUTA_YTDLP = fs.existsSync(path.join(CARPETA_BIN, 'yt-dlp')) ? path.join(CARPETA_BIN, 'yt-dlp') : 'yt-dlp';

let RUTA_FFMPEG = null;
try { RUTA_FFMPEG = require('ffmpeg-static'); }
catch (err) { RUTA_FFMPEG = fs.existsSync(path.join(CARPETA_BIN, 'ffmpeg')) ? path.join(CARPETA_BIN, 'ffmpeg') : null; }

const ARGS_ANTIBLOQUEO = ['--extractor-args', 'youtube:player_client=android,web,ios'];

const RUTA_COOKIES_YOUTUBE = process.env.RUTA_COOKIES_YOUTUBE || '/etc/secrets/cookies.txt';
const RUTA_COOKIES_FACEBOOK = process.env.RUTA_COOKIES_FACEBOOK || '/etc/secrets/cookies_facebook.txt';
// ── NUEVO: cookies opcionales de Instagram (mismo patrón que las demás) ─────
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
function extraerEnlaceInstagram(texto) { const m = (texto || '').match(ENLACE_INSTAGRAM); return m ? m[0] : null; }

const MAX_DESCARGAS_SIMULTANEAS = 2;
const MAX_EN_ESPERA = 8;
let descargasActivas = 0;
const colaEspera = [];

function adquirirTurno() {
  return new Promise((resolve, reject) => {
    const intentar = () => {
      if (descargasActivas < MAX_DESCARGAS_SIMULTANEAS) { descargasActivas++; resolve(); }
      else if (colaEspera.length < MAX_EN_ESPERA) { colaEspera.push(intentar); }
      else { reject(new Error('Servidor ocupado ahora mismo, intenta de nuevo en un momento')); }
    };
    intentar();
  });
}
function liberarTurno() {
  descargasActivas--;
  const siguiente = colaEspera.shift();
  if (siguiente) siguiente();
}

async function ejecutarDescarga(args, archivo, timeoutMs) {
  await adquirirTurno();
  try {
    return await new Promise((resolve, reject) => {
      execFile(RUTA_YTDLP, args, { timeout: timeoutMs || 120000 }, (err, stdout, stderr) => {
        if (err) { console.error('❌ yt-dlp stderr:', stderr?.slice(0, 500)); return reject(err); }
        if (fs.existsSync(archivo) && fs.statSync(archivo).size > 5000) resolve(archivo);
        else reject(new Error('Archivo vacío o no descargado'));
      });
    });
  } finally { liberarTurno(); }
}

function limpiarTemporalesViejos() {
  try {
    const ahora = Date.now();
    const archivos = fs.readdirSync(__dirname);
    for (const archivo of archivos) {
      if (/^temp_/.test(archivo) || /^cookies_temp_/.test(archivo)) {
        const ruta = path.join(__dirname, archivo);
        try { const stats = fs.statSync(ruta); if (ahora - stats.mtimeMs > 10 * 60 * 1000) fs.unlinkSync(ruta); } catch (err) {}
      }
    }
  } catch (err) {}
}
limpiarTemporalesViejos();
setInterval(limpiarTemporalesViejos, 5 * 60 * 1000);

async function descargarAudioTemp(url) {
  const enlaceLimpio = extraerEnlaceYoutube(url);
  if (!enlaceLimpio) throw new Error('Enlace de YouTube no válido');
  const id = enlaceLimpio.match(ENLACE_YOUTUBE)[1];
  const archivo = path.join(__dirname, `temp_${id}_${Date.now()}.m4a`);
  const args = [
    '-f', 'bestaudio[ext=m4a]/bestaudio', '-x', '--audio-format', 'm4a',
    '--no-playlist', '--retries', '5', '--socket-timeout', '30', '--no-check-certificates',
    ...ARGS_ANTIBLOQUEO, ...argsCookies(RUTA_COOKIES_YOUTUBE),
    ...(RUTA_FFMPEG ? ['--ffmpeg-location', RUTA_FFMPEG] : []),
    '-o', archivo, enlaceLimpio
  ];
  return ejecutarDescarga(args, archivo, 120000);
}

const DURACION_MAXIMA_VIDEO_SEGUNDOS = 20 * 60;

async function obtenerDuracionYoutube(url) {
  return new Promise((resolve, reject) => {
    const args = ['--no-warnings', ...ARGS_ANTIBLOQUEO, ...argsCookies(RUTA_COOKIES_YOUTUBE), '--print', 'duration', url];
    execFile(RUTA_YTDLP, args, { timeout: 30000 }, (err, stdout) => {
      if (err) return reject(err);
      const segundos = parseInt(String(stdout).trim(), 10);
      if (isNaN(segundos)) return reject(new Error('No se pudo leer la duración'));
      resolve(segundos);
    });
  });
}

async function descargarVideoYoutubeTemp(url) {
  const enlaceLimpio = extraerEnlaceYoutube(url);
  if (!enlaceLimpio) throw new Error('Enlace de YouTube no válido');
  const duracion = await obtenerDuracionYoutube(enlaceLimpio).catch(() => null);
  if (duracion && duracion > DURACION_MAXIMA_VIDEO_SEGUNDOS) {
    throw new Error(`El video dura más de ${Math.round(DURACION_MAXIMA_VIDEO_SEGUNDOS / 60)} minutos, no lo puedo descargar por ahora.`);
  }
  const id = enlaceLimpio.match(ENLACE_YOUTUBE)[1];
  const archivo = path.join(__dirname, `temp_video_${id}_${Date.now()}.mp4`);
  const args = [
    '-f', 'bv*[height<=720][ext=mp4]+ba[ext=m4a]/best[ext=mp4]/best',
    '--no-playlist', '--retries', '5', '--socket-timeout', '30',
    '--no-check-certificates', '--merge-output-format', 'mp4',
    ...ARGS_ANTIBLOQUEO, ...argsCookies(RUTA_COOKIES_YOUTUBE),
    ...(RUTA_FFMPEG ? ['--ffmpeg-location', RUTA_FFMPEG] : []),
    '-o', archivo, enlaceLimpio
  ];
  return ejecutarDescarga(args, archivo, 240000);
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
      ...argsCookies(RUTA_COOKIES_FACEBOOK), ...(RUTA_FFMPEG ? ['--ffmpeg-location', RUTA_FFMPEG] : []),
      '-o', archivo, enlaceLimpio
    ];
    const rutaFinal = await ejecutarDescarga(args, archivo, 120000);
    return { archivo: rutaFinal, tipo: 'audio' };
  }
  const archivo = path.join(__dirname, `temp_fbvideo_${idTemp}.mp4`);
  const args = [
    '-f', 'mp4/best', '--no-playlist', '--retries', '5', '--socket-timeout', '30',
    '--no-check-certificates', '--merge-output-format', 'mp4',
    ...argsCookies(RUTA_COOKIES_FACEBOOK), ...(RUTA_FFMPEG ? ['--ffmpeg-location', RUTA_FFMPEG] : []),
    '-o', archivo, enlaceLimpio
  ];
  const rutaFinal = await ejecutarDescarga(args, archivo, 180000);
  return { archivo: rutaFinal, tipo: 'video' };
}

// ── NUEVO: Instagram — mismo patrón que Facebook/YouTube, sin tocar nada de esos ──
async function descargarInstagramTemp(url) {
  const enlaceLimpio = extraerEnlaceInstagram(url);
  if (!enlaceLimpio) throw new Error('Enlace de Instagram no válido');
  const idTemp = Date.now();
  const archivo = path.join(__dirname, `temp_instagram_${idTemp}.mp4`);
  const args = [
    '-f', 'mp4/best', '--no-playlist', '--retries', '5', '--socket-timeout', '30',
    '--no-check-certificates', '--merge-output-format', 'mp4',
    ...argsCookies(RUTA_COOKIES_INSTAGRAM), ...(RUTA_FFMPEG ? ['--ffmpeg-location', RUTA_FFMPEG] : []),
    '-o', archivo, enlaceLimpio
  ];
  return ejecutarDescarga(args, archivo, 180000);
}

const app = express();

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
    console.error('❌ Error audio:', err.message);
    if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {});
    res.status(500).json({ error: 'No se pudo descargar el audio', detalle: err.message });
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
    console.error('❌ Error video:', err.message);
    if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {});
    res.status(500).json({ error: 'No se pudo descargar el video', detalle: err.message });
  }
});

app.get('/facebook', async (req, res) => {
  if (CLAVE_API && req.query.clave !== CLAVE_API) return res.status(401).json({ error: 'No autorizado' });
  const url = req.query.url;
  const tipo = (req.query.tipo || 'video').toLowerCase() === 'audio' ? 'audio' : 'video';
  if (!url || !ENLACE_FACEBOOK.test(url)) return res.status(400).json({ error: 'Enlace de Facebook no válido' });
  let archivo = null;
  try {
    const resultado = await descargarFacebookTemp(url, tipo);
    archivo = resultado.archivo;
    res.setHeader('Content-Type', resultado.tipo === 'audio' ? 'audio/mp4' : 'video/mp4');
    res.sendFile(archivo, () => { if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {}); });
  } catch (err) {
    console.error('❌ Error facebook:', err.message);
    if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {});
    res.status(500).json({ error: 'No se pudo descargar de Facebook', detalle: err.message });
  }
});

// ── NUEVO: ruta /instagram ───────────────────────────────────────────────
app.get('/instagram', async (req, res) => {
  if (CLAVE_API && req.query.clave !== CLAVE_API) return res.status(401).json({ error: 'No autorizado' });
  const url = req.query.url;
  if (!url || !ENLACE_INSTAGRAM.test(url)) return res.status(400).json({ error: 'Enlace de Instagram no válido' });
  let archivo = null;
  try {
    archivo = await descargarInstagramTemp(url);
    res.setHeader('Content-Type', 'video/mp4');
    res.sendFile(archivo, () => { if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {}); });
  } catch (err) {
    console.error('❌ Error instagram:', err.message);
    if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {});
    res.status(500).json({ error: 'No se pudo descargar de Instagram', detalle: err.message });
  }
});

app.get('/estado', (req, res) => { res.json({ descargasActivas, enEspera: colaEspera.length, maxSimultaneas: MAX_DESCARGAS_SIMULTANEAS }); });

app.get('/', (req, res) => res.send('🎵🎬 Servicio de descargas activo (YouTube · Facebook · Instagram)'));

app.listen(PUERTO, () => console.log(`🌐 Descargador activo en el puerto ${PUERTO}`));
