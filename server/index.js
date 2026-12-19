import 'dotenv/config'
import express from 'express'
import jwt from 'jsonwebtoken'
import bcrypt from 'bcryptjs'
import nodemailer from 'nodemailer'
import multer from 'multer'
import { readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DATA_FILE = join(__dirname, 'data.json')
const UPLOADS_DIR = join(__dirname, 'uploads')
mkdirSync(UPLOADS_DIR, { recursive: true })

const app = express()
app.use(express.json())
app.use('/uploads', express.static(UPLOADS_DIR))

const storage = multer.diskStorage({
  destination: UPLOADS_DIR,
  filename: (req, file, cb) => {
    const ext = file.originalname.split('.').pop().toLowerCase()
    cb(null, `${Date.now()}.${ext}`)
  },
})
const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif'])
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = file.originalname.split('.').pop().toLowerCase()
    const ok = IMAGE_EXTS.has(ext)
    cb(ok ? null : Object.assign(new Error('Photos must be JPG, PNG, WebP, GIF or AVIF'), { status: 400 }), ok)
  },
})

// ── Config ────────────────────────────────────────────────────────────────────
const { ADMIN_PASSWORD, JWT_SECRET } = process.env
if (!ADMIN_PASSWORD || !JWT_SECRET) {
  console.error('ADMIN_PASSWORD and JWT_SECRET must be set')
  process.exit(1)
}

// Load stored hash from data.json if present, otherwise hash the env password
const _initialData = JSON.parse(readFileSync(DATA_FILE, 'utf8'))
let currentPasswordHash = _initialData.passwordHash || bcrypt.hashSync(ADMIN_PASSWORD, 10)

// ── Mailer ────────────────────────────────────────────────────────────────────
const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.GMAIL_USER,
    pass: process.env.GMAIL_APP_PASSWORD,
  },
})

// ── Helpers ───────────────────────────────────────────────────────────────────
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const oneLine = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ')
const readData  = () => JSON.parse(readFileSync(DATA_FILE, 'utf8'))
const writeData = (data) => writeFileSync(DATA_FILE, JSON.stringify(data, null, 2))

const authenticate = (req, res, next) => {
  const auth = req.headers.authorization
  if (!auth || !auth.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' })
  try {
    req.user = jwt.verify(auth.slice(7), JWT_SECRET)
    next()
  } catch {
    res.status(401).json({ error: 'Invalid token' })
  }
}

// ── Public routes ─────────────────────────────────────────────────────────────

// Get all site data
app.get('/api/data', (req, res) => {
  const { passwordHash, ...data } = readData()
  res.json(data)
})

// Login
app.post('/api/login', (req, res) => {
  const { password } = req.body
  if (typeof password !== 'string' || !bcrypt.compareSync(password, currentPasswordHash)) {
    return res.status(401).json({ error: 'Incorrect password' })
  }
  const token = jwt.sign({ admin: true }, JWT_SECRET, { expiresIn: '7d' })
  res.json({ token })
})

// Send contact email
app.post('/api/contact', async (req, res) => {
  const { name, email, phone, message } = req.body
  if (!name || !email || !message) return res.status(400).json({ error: 'Name, email, and message are required' })

  try {
    await transporter.sendMail({
      from: `"Blackpaw Cottage Website" <${process.env.GMAIL_USER}>`,
      to: 'tami.titheridge@gmail.com',
      cc: process.env.CONTACT_EMAIL || process.env.GMAIL_USER,
      replyTo: email,
      subject: `🐾 Garden request from ${oneLine(name)}`,
      html: `
        <div style="font-family: Georgia, serif; max-width: 500px; color: #2a2018;">
          <h2 style="color: #3d5a36;">New garden request from your website</h2>
          <p><strong>From:</strong> ${esc(name)}</p>
          <p><strong>Email:</strong> <a href="mailto:${esc(email)}">${esc(email)}</a></p>
          ${phone ? `<p><strong>Phone:</strong> ${esc(phone)}</p>` : ''}
          <hr style="border: none; border-top: 1px solid #e0d8c8; margin: 1rem 0;" />
          <p style="line-height: 1.7;">${esc(message).replace(/\n/g, '<br>')}</p>
          <hr style="border: none; border-top: 1px solid #e0d8c8; margin: 1rem 0;" />
          <p style="font-size: 0.85rem; color: #a89880;">Sent from blackpawcottage.com</p>
        </div>
      `,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('Email error:', err)
    res.status(500).json({ error: 'Sorry, your message could not be sent. Please try again later.' })
  }
})

// Update store open/closed status
app.put('/api/store-status', authenticate, (req, res) => {
  const data = readData()
  if (typeof req.body.storeClosed === 'boolean') data.storeClosed = req.body.storeClosed
  if (typeof req.body.storeClosedMessage === 'string') data.storeClosedMessage = req.body.storeClosedMessage
  writeData(data)
  res.json({ storeClosed: data.storeClosed, storeClosedMessage: data.storeClosedMessage })
})

// Place order — decrements stock across herbs/orchard/pantry and sends email
app.post('/api/order', async (req, res) => {
  const { storeClosed, storeClosedMessage } = readData()
  if (storeClosed) {
    return res.status(503).json({ error: storeClosedMessage || 'Orders are closed for this harvest window.' })
  }
  const { name, phone, email, items } = req.body
  if (!name || !email || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Name, email and at least one item are required' })
  }
  if (items.length > 100 || items.some(i => !i || !Number.isInteger(i.qty) || i.qty < 1 || i.qty > 1000)) {
    return res.status(400).json({ error: 'Item quantities must be whole numbers' })
  }

  // Stock only goes down once the order email has been sent
  const takeFromStock = () => {
    const data = readData()
    for (const item of items) {
      for (const collection of ['herbs', 'orchard', 'pantry']) {
        const entry = data[collection]?.find(h => h.id === item.id)
        if (!entry || entry.stockQty === null || entry.stockQty === undefined) continue
        entry.stockQty = Math.max(0, entry.stockQty - item.qty)
        if (entry.stockQty === 0) {
          entry.status = 'gone'
        } else if (entry.stockQty <= 3 && entry.status === 'available') {
          entry.status = 'limited'
        }
      }
    }
    writeData(data)
  }

  const itemRows = items
    .map(i => `<tr><td style="padding:4px 16px 4px 0">${esc(i.emoji)} ${esc(i.name)}</td><td style="padding:4px 0">× ${i.qty}</td></tr>`)
    .join('')

  try {
    await transporter.sendMail({
      from: `"Blackpaw Cottage Website" <${process.env.GMAIL_USER}>`,
      to: 'tami.titheridge@gmail.com',
      cc: process.env.CONTACT_EMAIL || process.env.GMAIL_USER,
      replyTo: email,
      subject: `🌿 New order from ${oneLine(name)}`,
      html: `
        <div style="font-family:Georgia,serif;max-width:520px;color:#2a2018">
          <h2 style="color:#3d5a36">New order from your website</h2>
          <table style="border-collapse:collapse;margin-bottom:1rem">
            <tr><td style="padding:4px 16px 4px 0"><strong>Name</strong></td><td>${esc(name)}</td></tr>
            <tr><td style="padding:4px 16px 4px 0"><strong>Phone</strong></td><td>${esc(phone)}</td></tr>
            <tr><td style="padding:4px 16px 4px 0"><strong>Email</strong></td><td><a href="mailto:${esc(email)}">${esc(email)}</a></td></tr>
          </table>
          <hr style="border:none;border-top:1px solid #e0d8c8;margin:1rem 0"/>
          <h3 style="color:#3d5a36;margin-bottom:0.5rem">Items requested</h3>
          <table style="border-collapse:collapse;line-height:1.9">${itemRows}</table>
          <hr style="border:none;border-top:1px solid #e0d8c8;margin:1rem 0"/>
          <p style="font-size:0.85rem;color:#a89880">Sent from blackpawcottage.com</p>
        </div>
      `,
    })
    takeFromStock()
    res.json({ ok: true })
  } catch (err) {
    console.error('Email error:', err)
    res.status(500).json({ error: 'Sorry, your order could not be sent. Please try again later.' })
  }
})

// ── Protected routes ──────────────────────────────────────────────────────────

// Change admin password
app.post('/api/change-password', authenticate, (req, res) => {
  const { currentPassword, newPassword } = req.body
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Current and new password are required' })
  }
  if (!bcrypt.compareSync(currentPassword, currentPasswordHash)) {
    return res.status(401).json({ error: 'Current password is incorrect' })
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters' })
  }
  currentPasswordHash = bcrypt.hashSync(newPassword, 10)
  const data = readData()
  data.passwordHash = currentPasswordHash
  writeData(data)
  res.json({ ok: true })
})

// Update hero text
app.put('/api/hero', authenticate, (req, res) => {
  const data = readData()
  data.hero = { ...data.hero, ...req.body }
  writeData(data)
  res.json(data.hero)
})

// Upload photo
app.post('/api/photos', authenticate, upload.single('photo'), (req, res) => {
  const data = readData()
  const newPhoto = {
    id: Date.now(),
    filename: req.file.filename,
    caption: req.body.caption || '',
    rotation: 0,
    width: 100,
  }
  data.photos.push(newPhoto)
  writeData(data)
  res.json(newPhoto)
})

// Update all photos metadata (rotation, width, caption, order)
app.put('/api/photos', authenticate, (req, res) => {
  const data = readData()
  data.photos = req.body
  writeData(data)
  res.json(data.photos)
})

// Delete photo
app.delete('/api/photos/:id', authenticate, (req, res) => {
  const data = readData()
  const photo = data.photos.find(p => p.id === Number(req.params.id))
  if (photo) {
    try { unlinkSync(join(UPLOADS_DIR, photo.filename)) } catch {}
    data.photos = data.photos.filter(p => p.id !== Number(req.params.id))
    writeData(data)
  }
  res.json({ ok: true })
})

// Update about text
app.put('/api/about', authenticate, (req, res) => {
  const data = readData()
  data.about = { ...data.about, ...req.body }
  writeData(data)
  res.json(data.about)
})

// Get all herbs
app.get('/api/herbs', authenticate, (req, res) => {
  res.json(readData().herbs)
})

// Add herb
app.post('/api/herbs', authenticate, (req, res) => {
  const data = readData()
  const newHerb = { ...req.body, id: Date.now() }
  data.herbs.push(newHerb)
  writeData(data)
  res.json(newHerb)
})

// Update herb
app.put('/api/herbs/:id', authenticate, (req, res) => {
  const data = readData()
  const idx = data.herbs.findIndex(h => h.id === Number(req.params.id))
  if (idx === -1) return res.status(404).json({ error: 'Herb not found' })
  data.herbs[idx] = { ...data.herbs[idx], ...req.body }
  writeData(data)
  res.json(data.herbs[idx])
})

// Delete herb
app.delete('/api/herbs/:id', authenticate, (req, res) => {
  const data = readData()
  data.herbs = data.herbs.filter(h => h.id !== Number(req.params.id))
  writeData(data)
  res.json({ ok: true })
})

// Get all orchard items
app.get('/api/orchard', authenticate, (req, res) => {
  res.json(readData().orchard)
})

// Add orchard item
app.post('/api/orchard', authenticate, (req, res) => {
  const data = readData()
  const newItem = { ...req.body, id: Date.now() }
  data.orchard.push(newItem)
  writeData(data)
  res.json(newItem)
})

// Update orchard item
app.put('/api/orchard/:id', authenticate, (req, res) => {
  const data = readData()
  const idx = data.orchard.findIndex(h => h.id === Number(req.params.id))
  if (idx === -1) return res.status(404).json({ error: 'Item not found' })
  data.orchard[idx] = { ...data.orchard[idx], ...req.body }
  writeData(data)
  res.json(data.orchard[idx])
})

// Delete orchard item
app.delete('/api/orchard/:id', authenticate, (req, res) => {
  const data = readData()
  data.orchard = data.orchard.filter(h => h.id !== Number(req.params.id))
  writeData(data)
  res.json({ ok: true })
})

// Get all pantry items
app.get('/api/pantry', authenticate, (req, res) => {
  res.json(readData().pantry)
})

// Add pantry item
app.post('/api/pantry', authenticate, (req, res) => {
  const data = readData()
  const newItem = { ...req.body, id: Date.now() }
  data.pantry.push(newItem)
  writeData(data)
  res.json(newItem)
})

// Update pantry item
app.put('/api/pantry/:id', authenticate, (req, res) => {
  const data = readData()
  const idx = data.pantry.findIndex(h => h.id === Number(req.params.id))
  if (idx === -1) return res.status(404).json({ error: 'Item not found' })
  data.pantry[idx] = { ...data.pantry[idx], ...req.body }
  writeData(data)
  res.json(data.pantry[idx])
})

// Delete pantry item
app.delete('/api/pantry/:id', authenticate, (req, res) => {
  const data = readData()
  data.pantry = data.pantry.filter(h => h.id !== Number(req.params.id))
  writeData(data)
  res.json({ ok: true })
})

// Upload photo for a specific herb
app.post('/api/herbs/:id/photo', authenticate, upload.single('photo'), (req, res) => {
  const data = readData()
  const idx = data.herbs.findIndex(h => h.id === Number(req.params.id))
  if (idx === -1) return res.status(404).json({ error: 'Herb not found' })
  if (data.herbs[idx].photo) {
    try { unlinkSync(join(UPLOADS_DIR, data.herbs[idx].photo)) } catch {}
  }
  data.herbs[idx].photo = req.file.filename
  writeData(data)
  res.json({ photo: req.file.filename })
})

// Delete photo for a specific herb
app.delete('/api/herbs/:id/photo', authenticate, (req, res) => {
  const data = readData()
  const idx = data.herbs.findIndex(h => h.id === Number(req.params.id))
  if (idx === -1) return res.status(404).json({ error: 'Herb not found' })
  if (data.herbs[idx].photo) {
    try { unlinkSync(join(UPLOADS_DIR, data.herbs[idx].photo)) } catch {}
    delete data.herbs[idx].photo
    writeData(data)
  }
  res.json({ ok: true })
})

// Upload photo for a specific orchard item
app.post('/api/orchard/:id/photo', authenticate, upload.single('photo'), (req, res) => {
  const data = readData()
  const idx = data.orchard.findIndex(h => h.id === Number(req.params.id))
  if (idx === -1) return res.status(404).json({ error: 'Item not found' })
  if (data.orchard[idx].photo) {
    try { unlinkSync(join(UPLOADS_DIR, data.orchard[idx].photo)) } catch {}
  }
  data.orchard[idx].photo = req.file.filename
  writeData(data)
  res.json({ photo: req.file.filename })
})

// Delete photo for a specific orchard item
app.delete('/api/orchard/:id/photo', authenticate, (req, res) => {
  const data = readData()
  const idx = data.orchard.findIndex(h => h.id === Number(req.params.id))
  if (idx === -1) return res.status(404).json({ error: 'Item not found' })
  if (data.orchard[idx].photo) {
    try { unlinkSync(join(UPLOADS_DIR, data.orchard[idx].photo)) } catch {}
    delete data.orchard[idx].photo
    writeData(data)
  }
  res.json({ ok: true })
})

// Upload photo for a specific pantry item
app.post('/api/pantry/:id/photo', authenticate, upload.single('photo'), (req, res) => {
  const data = readData()
  const idx = data.pantry.findIndex(h => h.id === Number(req.params.id))
  if (idx === -1) return res.status(404).json({ error: 'Item not found' })
  if (data.pantry[idx].photo) {
    try { unlinkSync(join(UPLOADS_DIR, data.pantry[idx].photo)) } catch {}
  }
  data.pantry[idx].photo = req.file.filename
  writeData(data)
  res.json({ photo: req.file.filename })
})

// Delete photo for a specific pantry item
app.delete('/api/pantry/:id/photo', authenticate, (req, res) => {
  const data = readData()
  const idx = data.pantry.findIndex(h => h.id === Number(req.params.id))
  if (idx === -1) return res.status(404).json({ error: 'Item not found' })
  if (data.pantry[idx].photo) {
    try { unlinkSync(join(UPLOADS_DIR, data.pantry[idx].photo)) } catch {}
    delete data.pantry[idx].photo
    writeData(data)
  }
  res.json({ ok: true })
})

// ── Start ─────────────────────────────────────────────────────────────────────
app.use((err, req, res, next) => {
  const status = err.status || (err.code?.startsWith('LIMIT_') ? 400 : 500)
  if (status >= 500) console.error(err)
  res.status(status).json({ error: status < 500 ? err.message : 'Something went wrong' })
})

const PORT = process.env.PORT || 3001
app.listen(PORT, '127.0.0.1', () => {
  console.log(`API server running on http://localhost:${PORT}`)
})
