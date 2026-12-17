require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mysql = require('mysql2/promise');

const app = express();

// Izinkan body JSON besar untuk upload foto Base64 (maks 3 foto x 1 MB)
app.use(express.json({ limit: '10mb' }));
app.use(cors({ origin: true, credentials: true }));

// Koneksi Pool TiDB Cloud (MySQL dengan SSL/TLS)
const caCert = process.env.TIDB_CA_CERT
  ? process.env.TIDB_CA_CERT.replace(/\\n/g, '\n')
  : undefined;

const pool = mysql.createPool({
  host: process.env.TIDB_HOST,
  port: Number(process.env.TIDB_PORT || 4000),
  user: process.env.TIDB_USER,
  password: process.env.TIDB_PASSWORD,
  database: process.env.TIDB_DATABASE || 'hse_sunrise_steel',
  ssl: caCert ? { ca: caCert, minVersion: 'TLSv1.2' } : { minVersion: 'TLSv1.2' },
  waitForConnections: true,
  connectionLimit: 2,
  queueLimit: 0
});

// Middleware validasi x-api-key
function verifyApiKey(req, res, next) {
  const expected = process.env.APP_API_KEY;
  if (!expected) return next();
  const provided = req.headers['x-api-key'];
  if (provided !== expected) {
    return res.status(401).json({ status: 'error', message: 'API key tidak valid.' });
  }
  next();
}

// Helper format tanggal YYYY-MM-DD
function formatDate(val) {
  if (!val) return '';
  if (val instanceof Date) return val.toISOString().split('T')[0];
  return String(val).slice(0, 10);
}

// Helper upload gambar Base64 ke Google Drive Bridge
async function uploadToDriveBridge(dataUrl, fileName) {
  if (!dataUrl || !String(dataUrl).startsWith('data:image')) {
    return dataUrl || '';
  }
  const bridgeUrl = process.env.DRIVE_BRIDGE_URL;
  const bridgeSecret = process.env.DRIVE_BRIDGE_SECRET;
  if (!bridgeUrl || !bridgeSecret) {
    throw new Error('DRIVE_BRIDGE_URL atau DRIVE_BRIDGE_SECRET belum diatur di Vercel.');
  }

  const resp = await fetch(bridgeUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({
      secret: bridgeSecret,
      dataUrl,
      fileName
    })
  });
  const json = await resp.json();
  if (json.status !== 'success' || !json.url) {
    throw new Error(json.message || 'Gagal upload gambar ke Google Drive.');
  }
  return json.url;
}

// Cek status server
app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'online', database: 'connected' });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// LOGIN
app.post('/api/login', verifyApiKey, async (req, res) => {
  try {
    const { username, password } = req.body || {};
    const [rows] = await pool.query(
      'SELECT id_user, username, type, nama, jenis_kelamin, jabatan, departemen FROM users WHERE LOWER(username) = LOWER(?) AND password = ? LIMIT 1',
      [String(username || '').trim(), String(password || '').trim()]
    );
    if (rows.length === 0) {
      return res.status(401).json({ status: 'error', message: 'Username atau password salah.' });
    }
    const r = rows[0];
    res.json({
      status: 'success',
      user: {
        Id_User: r.id_user,
        username: r.username,
        Type: r.type,
        Nama: r.nama,
        Jenis_Kelamin: r.jenis_kelamin,
        Jabatan: r.jabatan,
        Departemen: r.departemen
      }
    });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// AMBIL SEMUA DATA (users, projects, reminders, settings)
app.get('/api/data', verifyApiKey, async (req, res) => {
  try {
    const [userRows] = await pool.query(
      'SELECT id_user, username, type, nama, jenis_kelamin, jabatan, departemen FROM users ORDER BY id_user ASC'
    );
    const users = userRows.map((r) => ({
      Id_User: r.id_user,
      username: r.username,
      Type: r.type,
      Nama: r.nama,
      Jenis_Kelamin: r.jenis_kelamin,
      Jabatan: r.jabatan,
      Departemen: r.departemen
    }));

    const [projRows] = await pool.query('SELECT * FROM projects ORDER BY id_project ASC');
    const projects = projRows.map((r) => ({
      Tanggal: formatDate(r.tanggal),
      id_project: r.id_project,
      Nama_Project: r.nama_project,
      Deskripsi: r.deskripsi,
      Link_Drive: r.link_drive,
      Fotos: [r.foto_1, r.foto_2, r.foto_3].filter((u) => u && String(u).trim() !== ''),
      Estimasi_Dibutuhkan: formatDate(r.estimasi_dibutuhkan),
      Status: r.status,
      Created_By: r.created_by || '',
      Tanggal_Receive: formatDate(r.tgl_receive),
      Tanggal_Approve: formatDate(r.tgl_approve),
      Tanggal_Proses: formatDate(r.tgl_proses),
      Tanggal_Revisi: r.tgl_revisi || '',
      Tanggal_Finish: formatDate(r.tgl_finish)
    }));

    const [remRows] = await pool.query('SELECT * FROM reminders ORDER BY id_reminder ASC');
    const reminders = remRows.map((r) => ({
      Id_Reminder: r.id_reminder,
      Tanggal: formatDate(r.tanggal),
      id_project: r.id_project,
      Nama_Project: r.nama_project,
      Status_Project: r.status_project
    }));

    const [setRows] = await pool.query('SELECT setting_key, setting_value FROM app_settings');
    const settings = { login_logo: '', login_bg: '' };
    setRows.forEach((r) => {
      if (r.setting_key) settings[r.setting_key] = r.setting_value || '';
    });

    res.json({ status: 'success', users, projects, reminders, settings });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// CREATE PROJECT (Upload foto ke Google Drive, simpan LINK ke TiDB Cloud)
app.post('/api/projects', verifyApiKey, async (req, res) => {
  try {
    const { project, reminder } = req.body || {};
    const [maxRows] = await pool.query('SELECT id_project FROM projects ORDER BY id_project DESC LIMIT 1');
    let nextNum = 1;
    if (maxRows.length > 0) {
      const m = String(maxRows[0].id_project).match(/\d+/);
      if (m) nextNum = parseInt(m[0], 10) + 1;
    }
    const autoIdProject = 'P' + String(nextNum).padStart(4, '0');

    const fotoUrls = ['', '', ''];
    const rawFotos = Array.isArray(project.Fotos) ? project.Fotos.slice(0, 3) : [];
    for (let i = 0; i < rawFotos.length; i++) {
      if (rawFotos[i]) {
        fotoUrls[i] = await uploadToDriveBridge(rawFotos[i], `${autoIdProject}_Foto_${i + 1}.jpg`);
      }
    }

    await pool.query(
      `INSERT INTO projects
       (id_project, tanggal, nama_project, deskripsi, link_drive, foto_1, foto_2, foto_3, estimasi_dibutuhkan, status, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Open', ?)`,
      [
        autoIdProject,
        project.Tanggal,
        project.Nama_Project,
        project.Deskripsi,
        project.Link_Drive,
        fotoUrls[0] || null,
        fotoUrls[1] || null,
        fotoUrls[2] || null,
        project.Estimasi_Dibutuhkan,
        project.Created_By || ''
      ]
    );

    const [maxRem] = await pool.query('SELECT id_reminder FROM reminders ORDER BY id_reminder DESC LIMIT 1');
    let nextRem = 1;
    if (maxRem.length > 0) {
      const mr = String(maxRem[0].id_reminder).match(/\d+/);
      if (mr) nextRem = parseInt(mr[0], 10) + 1;
    }
    const autoRemId = 'R' + String(nextRem).padStart(4, '0');

    await pool.query(
      `INSERT INTO reminders (id_reminder, tanggal, id_project, nama_project, status_project)
       VALUES (?, ?, ?, ?, 'Open')`,
      [autoRemId, (reminder && reminder.Tanggal) || project.Estimasi_Dibutuhkan, autoIdProject, project.Nama_Project]
    );

    res.status(201).json({
      status: 'success',
      id_project: autoIdProject,
      fotos: fotoUrls.filter(Boolean)
    });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// UPDATE STATUS PROJECT + CATAT TANGGAL TAHAP (Revisi digabung 1 kolom)
app.put('/api/projects/:id/status', verifyApiKey, async (req, res) => {
  try {
    const idProject = req.params.id;
    const { newStatus, reminder } = req.body || {};
    const today = (reminder && reminder.Tanggal) || new Date().toISOString().split('T')[0];

    const [existRows] = await pool.query('SELECT * FROM projects WHERE id_project = ? LIMIT 1', [idProject]);
    if (existRows.length === 0) {
      return res.status(404).json({ status: 'error', message: 'Project tidak ditemukan.' });
    }
    const current = existRows[0];

    const updates = { status: newStatus };
    if (newStatus === 'Receive' && !current.tgl_receive) updates.tgl_receive = today;
    if (newStatus === 'Approve' && !current.tgl_approve) updates.tgl_approve = today;
    if (newStatus === 'Proses' && !current.tgl_proses) updates.tgl_proses = today;
    if (newStatus === 'Revisi') {
      updates.tgl_revisi = current.tgl_revisi && current.tgl_revisi.trim() !== ''
        ? `${current.tgl_revisi.trim()}, ${today}`
        : today;
    }
    if (newStatus === 'Finish') updates.tgl_finish = today;

    const fields = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
    const vals = [...Object.values(updates), idProject];
    await pool.query(`UPDATE projects SET ${fields} WHERE id_project = ?`, vals);

    const [maxRem] = await pool.query('SELECT id_reminder FROM reminders ORDER BY id_reminder DESC LIMIT 1');
    let nextRem = 1;
    if (maxRem.length > 0) {
      const mr = String(maxRem[0].id_reminder).match(/\d+/);
      if (mr) nextRem = parseInt(mr[0], 10) + 1;
    }
    const autoRemId = 'R' + String(nextRem).padStart(4, '0');

    await pool.query(
      `INSERT INTO reminders (id_reminder, tanggal, id_project, nama_project, status_project)
       VALUES (?, ?, ?, ?, ?)`,
      [autoRemId, today, idProject, (reminder && reminder.Nama_Project) || current.nama_project, newStatus]
    );

    res.json({ status: 'success', id_project: idProject, newStatus });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// USERS CRUD
app.post('/api/users', verifyApiKey, async (req, res) => {
  try {
    const { user } = req.body || {};
    const [maxRows] = await pool.query('SELECT id_user FROM users ORDER BY id_user DESC LIMIT 1');
    let nextNum = 1;
    if (maxRows.length > 0) {
      const m = String(maxRows[0].id_user).match(/\d+/);
      if (m) nextNum = parseInt(m[0], 10) + 1;
    }
    const autoIdUser = 'U' + String(nextNum).padStart(3, '0');

    await pool.query(
      `INSERT INTO users (id_user, username, password, type, nama, jenis_kelamin, jabatan, departemen)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [autoIdUser, user.username, user.password, user.Type, user.Nama, user.Jenis_Kelamin, user.Jabatan, user.Departemen]
    );
    res.status(201).json({ status: 'success', Id_User: autoIdUser });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.put('/api/users/:id', verifyApiKey, async (req, res) => {
  try {
    const idUser = req.params.id;
    const { user } = req.body || {};
    if (user.password && String(user.password).trim() !== '') {
      await pool.query(
        'UPDATE users SET username=?, password=?, type=?, nama=?, jenis_kelamin=?, jabatan=?, departemen=? WHERE id_user=?',
        [user.username, user.password, user.Type, user.Nama, user.Jenis_Kelamin, user.Jabatan, user.Departemen, idUser]
      );
    } else {
      await pool.query(
        'UPDATE users SET username=?, type=?, nama=?, jenis_kelamin=?, jabatan=?, departemen=? WHERE id_user=?',
        [user.username, user.Type, user.Nama, user.Jenis_Kelamin, user.Jabatan, user.Departemen, idUser]
      );
    }
    res.json({ status: 'success', Id_User: idUser });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.delete('/api/users/:id', verifyApiKey, async (req, res) => {
  try {
    await pool.query('DELETE FROM users WHERE id_user = ?', [req.params.id]);
    res.json({ status: 'success' });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// SETTINGS (Upload logo/bg ke Google Drive, simpan LINK ke TiDB Cloud)
app.post('/api/settings', verifyApiKey, async (req, res) => {
  try {
    const { settings } = req.body || {};
    const logoUrl = settings.login_logo
      ? await uploadToDriveBridge(settings.login_logo, 'CUSTOM_LOGIN_LOGO.png')
      : '';
    const bgUrl = settings.login_bg
      ? await uploadToDriveBridge(settings.login_bg, 'CUSTOM_LOGIN_BG.jpg')
      : '';

    await pool.query(
      'INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
      ['login_logo', logoUrl]
    );
    await pool.query(
      'INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
      ['login_bg', bgUrl]
    );

    res.json({ status: 'success', settings: { login_logo: logoUrl, login_bg: bgUrl } });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

module.exports = app;