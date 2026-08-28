const express = require('express');
const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');

const ENLACE_YOUTUBE = /(?:https?:\/\/)?(?:www\.)?(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/)([a-zA-Z0-9_-]{11})/;
const PUERTO = process.env.PORT || 3000;
const CLAVE_API = process.env.CLAVE_API || ''; // opcional: protege tu servicio de que cualquiera lo use

async function descargarAudioTemp(url) {
  const id = url.match(ENLACE_YOUTUBE)[1];
  const archivo = path.join(__dirname, `temp_${id}_${Date.now()}.m4a`);
  return new Promise((resolve, reject) => {
    const cmd = [
      'yt-dlp',
      '-f', 'bestaudio[ext=m4a]/bestaudio',
      '--no-playlist', '--retries', '5', '--socket-timeout', '30',
      '--no-check-certificates',
      '-o', `"${archivo}"`, `"${url}"`
    ].join(' ');
    exec(cmd, { timeout: 120000 }, (err) => {
      if (err) return reject(err);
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
    res.status(500).json({ error: 'No se pudo descargar el audio' });
  }
});

app.get('/', (req, res) => res.send('🎵 Servicio de descargas activo'));

app.listen(PUERTO, () => console.log(`🌐 Descargador activo en el puerto ${PUERTO}`));
