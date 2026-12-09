import { Router } from 'express'
import crypto from 'crypto'
import db from '../database.js'

const adminRouter = Router()
const publicRouter = Router()
const formTypes = new Set(['geral', 'corporal', 'criolipolise', 'facial'])
const linkLifetimeMs = 7 * 24 * 60 * 60 * 1000
const anamnesisMarker = '[[MITTA_ANAMNESE_V1]]'

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex')
}

function linkToJSON(row) {
  return {
    id: row.id,
    patientId: row.patient_id,
    patientName: row.display_patient_name || row.patient_name,
    formType: row.form_type,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    submittedAt: row.submitted_at,
    signerName: row.signer_name,
    signatureImage: row.signature_image,
    answers: row.answers,
  }
}

function getPublicLink(token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null
  return db.prepare('SELECT * FROM patient_anamnesis_links WHERE token_hash = ?').get(hashToken(token))
}

adminRouter.post('/links', async (req, res) => {
  const { patientId = null, patientName = '', formType } = req.body
  if (!formTypes.has(formType) || (!patientId && (typeof patientName !== 'string' || patientName.trim().length < 2))) {
    return res.status(400).json({ error: 'Informe o nome do paciente e o tipo de anamnese' })
  }

  const patient = patientId ? await db.prepare('SELECT id, name FROM patients WHERE id = ?').get(patientId) : null
  if (patientId && !patient) return res.status(404).json({ error: 'Paciente não encontrado' })
  const resolvedPatientName = patient?.name || patientName.trim()

  const token = crypto.randomBytes(32).toString('hex')
  const id = crypto.randomUUID()
  const createdAt = new Date().toISOString()
  const expiresAt = new Date(Date.now() + linkLifetimeMs).toISOString()

  await db.transaction(async (tx) => {
    if (patientId) {
      await tx.prepare(`
        UPDATE patient_anamnesis_links SET status = 'revoked'
        WHERE patient_id = ? AND form_type = ? AND status = 'pending'
      `).run(patientId, formType)
    }
    await tx.prepare(`
      INSERT INTO patient_anamnesis_links (id, patient_id, patient_name, token_hash, form_type, status, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
    `).run(id, patientId, resolvedPatientName, hashToken(token), formType, createdAt, expiresAt)
  })()

  const savedLink = await db.prepare('SELECT id, token_hash, status FROM patient_anamnesis_links WHERE id = ?').get(id)
  if (!savedLink || savedLink.token_hash !== hashToken(token) || savedLink.status !== 'pending') {
    console.error('[Anamnese] convite não foi confirmado após o commit', { id, found: Boolean(savedLink), status: savedLink?.status })
    return res.status(500).json({ error: 'O convite não foi confirmado no banco. Tente novamente.' })
  }

  res.status(201).json({ id, token, expiresAt })
})

adminRouter.get('/', async (_req, res) => {
  res.set('Cache-Control', 'no-store')
  const rows = await db.prepare(`
    SELECT l.*, COALESCE(p.name, l.patient_name) AS display_patient_name
    FROM patient_anamnesis_links l
    LEFT JOIN patients p ON p.id = l.patient_id
    ORDER BY l.created_at DESC
  `).all()
  res.json(rows.map(linkToJSON))
})

adminRouter.get('/:patientId/links', async (req, res) => {
  res.set('Cache-Control', 'no-store')
  const rows = await db.prepare(`
    SELECT l.*, COALESCE(p.name, l.patient_name) AS display_patient_name
    FROM patient_anamnesis_links l
    LEFT JOIN patients p ON p.id = l.patient_id
    WHERE patient_id = ?
    ORDER BY l.created_at DESC
  `).all(req.params.patientId)
  res.json(rows.map(linkToJSON))
})

adminRouter.post('/links/:id/revoke', async (req, res) => {
  const result = await db.prepare(`
    UPDATE patient_anamnesis_links SET status = 'revoked'
    WHERE id = ? AND status = 'pending'
  `).run(req.params.id)
  if (!result.changes) return res.status(404).json({ error: 'Link pendente não encontrado' })
  res.json({ success: true })
})

publicRouter.get('/:token', async (req, res) => {
  res.set('Cache-Control', 'no-store')
  res.set('Referrer-Policy', 'no-referrer')
  const row = await getPublicLink(req.params.token)
  if (!row || row.status === 'revoked') return res.status(404).json({ error: 'Link inválido' })
  if (row.status === 'submitted') return res.status(410).json({ error: 'Esta anamnese já foi enviada' })
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    return res.status(410).json({ error: 'Este link expirou. Solicite um novo à clínica.' })
  }
  let patientName = row.patient_name
  if (row.patient_id) {
    const patient = await db.prepare('SELECT name FROM patients WHERE id = ?').get(row.patient_id)
    patientName = patient?.name || patientName
  }
  res.json({ patientName, formType: row.form_type, expiresAt: row.expires_at })
})

publicRouter.post('/:token', async (req, res) => {
  const { answers, signerName, signatureImage, consentAccepted } = req.body
  if (typeof signerName !== 'string' || signerName.trim().length < 3 || signerName.trim().length > 160) {
    return res.status(400).json({ error: 'Informe seu nome completo para assinar' })
  }
  if (consentAccepted !== true) {
    return res.status(400).json({ error: 'Confirme a declaração para enviar a anamnese' })
  }
  if (typeof signatureImage !== 'string' || !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(signatureImage) || signatureImage.length > 700000) {
    return res.status(400).json({ error: 'Assinatura inválida. Assine novamente no campo indicado.' })
  }
  if (!answers || typeof answers !== 'object' || Array.isArray(answers) || Object.keys(answers).length > 80) {
    return res.status(400).json({ error: 'Respostas inválidas' })
  }
  const entries = Object.entries(answers)
  if (entries.some(([key, value]) => key.length > 80 || typeof value !== 'string' || value.length > 5000)) {
    return res.status(400).json({ error: 'Uma ou mais respostas são inválidas' })
  }
  if (Buffer.byteLength(JSON.stringify(answers), 'utf8') > 50000) {
    return res.status(413).json({ error: 'O formulário excede o tamanho permitido' })
  }

  const token = req.params.token
  const signedAt = new Date().toISOString()
  const signedIp = req.ip || ''
  const userAgent = (req.get('user-agent') || '').slice(0, 500)

  const result = await db.transaction(async (tx) => {
    const link = await tx.prepare(`
      SELECT * FROM patient_anamnesis_links WHERE token_hash = ? FOR UPDATE
    `).get(hashToken(token))
    if (!link || link.status === 'revoked') return { status: 404 }
    if (link.status === 'submitted') return { status: 410, error: 'Esta anamnese já foi enviada' }
    if (new Date(link.expires_at).getTime() <= Date.now()) return { status: 410, error: 'Este link expirou' }

    if (link.patient_id) {
      const patient = await tx.prepare('SELECT notes FROM patients WHERE id = ? FOR UPDATE').get(link.patient_id)
      const currentNotes = patient?.notes || ''
      const markerIndex = currentNotes.indexOf(anamnesisMarker)
      let forms = {}
      let visibleNotes = currentNotes
      if (markerIndex >= 0) {
        visibleNotes = currentNotes.slice(0, markerIndex).trimEnd()
        try {
          forms = JSON.parse(currentNotes.slice(markerIndex + anamnesisMarker.length)).forms || {}
        } catch {
          forms = {}
        }
      }
      forms[link.form_type] = { answers, updatedAt: signedAt }
      const serialized = `${visibleNotes ? `${visibleNotes}\n\n` : ''}${anamnesisMarker}${JSON.stringify({ forms })}`
      await tx.prepare('UPDATE patients SET notes = ? WHERE id = ?').run(serialized, link.patient_id)
    }

    await tx.prepare(`
      UPDATE patient_anamnesis_links
      SET status = 'submitted', submitted_at = ?, signer_name = ?, answers = ?::jsonb, signature_image = ?,
          consent_accepted = true, signed_ip = ?, user_agent = ?
      WHERE id = ?
    `).run(signedAt, signerName.trim(), JSON.stringify(answers), signatureImage, signedIp, userAgent, link.id)
    return { status: 200 }
  })()

  if (result.status !== 200) {
    return res.status(result.status).json({ error: result.error || 'Link inválido' })
  }
  res.json({ success: true, submittedAt: signedAt })
})

export default { adminRouter, publicRouter }