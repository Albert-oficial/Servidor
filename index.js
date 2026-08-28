const express = require('express');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const ENLACE_YOUTUBE = /(?:https?:\/\/)?(?:www\.)?(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/)([a-zA-Z0-9_-]{11})/;
const PUERTO = process.env.PORT || 3000;
const CLAVE_API = process.env.CLAVE_API || '';

const CARPETA_BIN = path.join(__dirname, 'bin');
const RUTA_YTDLP = fs.existsSync(path.join(CARPETA_BIN, 'yt-dlp')) ? path.join(CARPETA_BIN, 'yt-dlp') : 'yt-dlp';

let RUTA_FFMPEG = null;
try { RUTA_FFMPEG = require('ffmpeg-static'); }
catch (err) { RUTA_FFMPEG = fs.existsSync(path.join(CARPETA_BIN, 'ffmpeg')) ? path.join(CARPETA_BIN, 'ffmpeg') : null; }

const ARGS_ANTIBLOQUEO = ['--extractor-args', 'youtube:player_client=android,web,ios'];

const RUTA_COOKIES_SECRETO = '/etc/secrets/cookies.txt';
const RUTA_COOKIES_TEMP = path.join(__dirname, 'cookies_temp.txt');
function argsCookies() {
  if (!fs.existsSync(RUTA_COOKIES_SECRETO)) return [];
  try {
    // Copiamos a un archivo SÍ editable: el original en /etc/secrets es de
    // solo lectura, y yt-dlp intenta reescribirlo al terminar.
    fs.copyFileSync(RUTA_COOKIES_SECRETO, RUTA_COOKIES_TEMP);
    return ['--cookies', RUTA_COOKIES_TEMP];
  } catch (err) {
    console.log('⚠️ No se pudo preparar cookies:', err.message);
    return [];
  }
}

function extraerEnlace(texto) {
  const m = (texto || '').match(ENLACE_YOUTUBE);
  return m ? m[0] : null;
}

async function descargarAudioTemp(url) {
  const enlaceLimpio = extraerEnlace(url);
  if (!enlaceLimpio) throw new Error('Enlace de YouTube no válido');
  const id = enlaceLimpio.match(ENLACE_YOUTUBE)[1];
  const archivo = path.join(__dirname, `temp_${id}_${Date.now()}.m4a`);

  return new Promise((resolve, reject) => {
    const args = [
      '-f', 'bestaudio[ext=m4a]/bestaudio',
      '-x', '--audio-format', 'm4a',
      '--no-playlist', '--retries', '5', '--socket-timeout', '30',
      '--no-check-certificates',
      ...ARGS_ANTIBLOQUEO,
      ...argsCookies(),
      ...(RUTA_FFMPEG ? ['--ffmpeg-location', RUTA_FFMPEG] : []),
      '-o', archivo,
      enlaceLimpio
    ];
    execFile(RUTA_YTDLP, args, { timeout: 120000 }, (err, stdout, stderr) => {
      if (err) {
        console.error('❌ yt-dlp stderr:', stderr?.slice(0, 500));
        return reject(err);
      }
      if (fs.existsSync(archivo) && fs.statSync(archivo).size > 5000) resolve(archivo);
      else reject(new Error('Archivo vacío o no descargado'));
    });
  });
}

const app = express();

app.get('/audio', async (req, res) => {
  if (CLAVE_API && req.query.clave !== CLAVE_API) {
    return res.status(401).json({ error: 'No autorizado' });
  }
  const url = req.query.url;
  if (!url || !ENLACE_YOUTUBE.test(url)) {
    return res.status(400).json({ error: 'Enlace de YouTube no válido' });
  }
  let archivo = null;
  try {
    archivo = await descargarAudioTemp(url);
    res.setHeader('Content-Type', 'audio/mp4');
    res.sendFile(archivo, () => {
      if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {});
    });
  } catch (err) {
    console.error('❌ Error:', err.message);
    if (archivo && fs.existsSync(archivo)) fs.unlink(archivo, () => {});
    res.status(500).json({ error: 'No se pudo descargar el audio', detalle: err.message });
  }
});

app.get('/', (req, res) => res.send('🎵 Servicio de descargas activo'));

app.listen(PUERTO, () => console.log(`🌐 Descargador activo en el puerto ${PUERTO}`));
