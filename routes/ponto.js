const express = require('express');
const router = express.Router();
const { db } = require('../config/database');
const { enviarEmailGenerico } = require('../config/notifications');
const { registrarLog } = require('../config/logger');
const { validarDataUrl } = require('../config/data-url');
const { nomesInativos } = require('./middleware/ativo');
const { exigirLogin, sessaoObrigatoria, autor } = require('./middleware/sessao');

const ehGestor = (role) => role === 'owner' || role === 'consultora_dashboard';

// O `usuario` de cada batida NÃO é trocado pelo da sessão: num aparelho compartilhado a fila
// offline de uma pessoa pode subir depois que outra entrou.
router.post('/sync', exigirLogin(), (req, res) => {
  const records = req.body.records || [];
  if (!Array.isArray(records)) {
    return res.status(400).json({ error: 'Registros inválidos.' });
  }

  if (records.length === 0) {
    return res.json({ success: true, count: 0 });
  }

  // Selfie da batida: data URL de imagem permitida (webp/jpeg/png) dentro do teto.
  const fotosInvalidas = [];
  records.forEach(r => {
    if (r && r.photo) {
      const v = validarDataUrl(r.photo);
      if (!v.ok) fotosInvalidas.push({ id: r.id, error: v.error });
    }
  });
  if (fotosInvalidas.length > 0) {
    return res.status(400).json({ success: false, error: 'Foto inválida em um ou mais registros.', invalidos: fotosInvalidas });
  }

  // Colaborador desligado (Hub ou owner) não registra ponto. Os registros dele são recusados e
  // devolvidos em `bloqueados`; os dos demais no mesmo lote seguem normalmente.
  return nomesInativos(records.map(r => r && r.usuario), (errAtivo, inativos) => {
    if (errAtivo) return res.status(500).json({ success: false, errors: [errAtivo.message] });
    if (inativos.size === 0) return gravarRegistros(records);
    const aceitos = records.filter(r => !(r && inativos.has(String(r.usuario || '').trim())));
    const bloqueados = records.filter(r => r && inativos.has(String(r.usuario || '').trim())).map(r => r.id);
    if (aceitos.length === 0) {
      return res.status(403).json({ success: false, error: 'Acesso desativado. Fale com a gestão.', bloqueados });
    }
    return gravarRegistros(aceitos, bloqueados);
  });

  function gravarRegistros(records, bloqueados) {
  const serverTime = new Date();
  const serverTimeIso = serverTime.toISOString();

  // Um upsert por batida de ponto virava um upsert por registro sincronizado
  // (normalmente 1, às vezes alguns quando o aparelho ficou offline). Agora é
  // um único INSERT multi-linha. Dedup por id — mesma chave do ON CONFLICT —
  // mantendo a última ocorrência caso o mesmo registro venha duas vezes no
  // mesmo lote.
  const porId = new Map();
  records.forEach(r => {
    const clientTime = new Date(r.timestamp);
    const deviationMs = Math.abs(serverTime.getTime() - clientTime.getTime());
    const deviationMinutes = deviationMs / (1000 * 60);
    porId.set(r.id, [r.id, r.usuario, r.timestamp, r.tipo, r.operacao || null, r.gps, r.accuracy, r.photo, r.hash, deviationMinutes, serverTimeIso]);
  });

  const placeholders = [];
  const params = [];
  porId.forEach(valores => {
    placeholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    params.push(...valores);
  });

  db.run(
    `INSERT INTO ponto_registros (id, usuario, timestamp, tipo, operacao, gps, accuracy, photo, hash, audit_deviation, criadoEm)
     VALUES ${placeholders.join(', ')}
     ON CONFLICT(id) DO UPDATE SET
       usuario = excluded.usuario,
       timestamp = excluded.timestamp,
       tipo = excluded.tipo,
       operacao = excluded.operacao,
       gps = excluded.gps,
       accuracy = excluded.accuracy,
       photo = excluded.photo,
       hash = excluded.hash,
       audit_deviation = excluded.audit_deviation`,
    params,
    function(err) {
      if (err) {
        return res.status(500).json({ success: false, errors: [err.message] });
      }
      return res.json(bloqueados && bloqueados.length
        ? { success: true, count: records.length, bloqueados }
        : { success: true, count: records.length });
    }
  );
  }
});

router.post('/ajuste', exigirLogin(), (req, res) => {
  const { id, data, tipo, motivo, comprovante } = req.body;
  const usuario = autor(req, req.body.usuario);
  if (comprovante) {
    const v = validarDataUrl(comprovante, { permitirPdf: true });
    if (!v.ok) return res.status(400).json({ error: `comprovante: ${v.error}` });
  }
  if (!id || !usuario || !data || !tipo) {
    return res.status(400).json({ error: 'Parâmetros obrigatórios ausentes.' });
  }

  nomesInativos([usuario], (errAtivo, inativos) => {
  if (errAtivo) return res.status(500).json({ error: errAtivo.message });
  if (inativos.size > 0) return res.status(403).json({ error: 'Acesso desativado. Fale com a gestão.' });
  const criadoEm = new Date().toISOString();
  db.run(
    'INSERT INTO ponto_ajustes (id, usuario, data, tipo, motivo, comprovante, status, criadoEm) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [id, usuario, data, tipo, motivo, comprovante, 'PENDING', criadoEm],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true });
    }
  );
  });
});

// Cada um vê o próprio ponto; gestor (owner / Líder de Operações) vê o de qualquer pessoa.
router.get('/historico', exigirLogin(), (req, res) => {
  const usuario = req.query.usuario || (req.sessao && req.sessao.usuario);
  if (!usuario) {
    return res.status(400).json({ error: 'Usuário é obrigatório.' });
  }
  if (sessaoObrigatoria() && !ehGestor(req.sessao.role) && usuario !== req.sessao.usuario) {
    return res.status(403).json({ error: 'Acesso negado.' });
  }

  db.all('SELECT * FROM ponto_registros WHERE usuario = ? ORDER BY timestamp ASC', [usuario], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    
    db.all('SELECT * FROM ponto_ajustes WHERE usuario = ? ORDER BY data ASC', [usuario], (err2, rows2) => {
      if (err2) return res.status(500).json({ error: err2.message });
      res.json({ registros: rows || [], ajustes: rows2 || [] });
    });
  });
});

// Relatório administrativo: gestor (owner / Líder de Operações) vê todos; os demais, só o
// próprio. Quem pede e o papel vêm da sessão.
router.get('/relatorio', exigirLogin(), (req, res) => {
  const { operacao } = req.query;

  const listar = (somenteDe) => {
    const filtros = [];
    const params = [];
    if (somenteDe) { filtros.push('usuario = ?'); params.push(somenteDe); }
    if (operacao && operacao !== 'todas') { filtros.push('operacao = ?'); params.push(operacao); }
    const onde = filtros.length ? ` WHERE ${filtros.join(' AND ')}` : '';
    db.all(`SELECT * FROM ponto_registros${onde} ORDER BY timestamp DESC LIMIT 5000`, params, (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ registros: rows || [] });
    });
  };

  if (sessaoObrigatoria()) return listar(ehGestor(req.sessao.role) ? null : req.sessao.usuario);

  // Modo de emergência: comportamento antigo, pelo ?usuario= (sem ele, devolve tudo).
  const userTrim = (req.query.usuario || '').trim();
  if (!userTrim) return listar(null);
  db.get('SELECT role FROM colaboradores WHERE nome = ?', [userTrim], (err, colab) => {
    if (err) return res.status(500).json({ error: err.message });
    listar(colab && ehGestor(colab.role) ? null : userTrim);
  });
});

// Envio da Folha de Ponto (PDF) para o contador. O PDF é gerado no cliente
// (jsPDF, mesma função do download) e chega aqui já em base64 — assim não
// precisamos duplicar a montagem do layout no servidor.
router.post('/folha-email', exigirLogin(), (req, res) => {
  const { email, assunto, mensagem, pdfBase64, nomeArquivo } = req.body;
  const remetente = autor(req, req.body.remetente);

  if (!email || !pdfBase64) {
    return res.status(400).json({ error: 'E-mail do contador e o PDF são obrigatórios.' });
  }

  const destinatarios = String(email)
    .split(/[;,]/)
    .map(e => e.trim())
    .filter(Boolean);

  if (destinatarios.length === 0) {
    return res.status(400).json({ error: 'Nenhum e-mail válido informado.' });
  }

  // Aceita qualquer variação de data URI (o jsPDF do cliente gera algo como
  // "data:application/pdf;filename=generated.pdf;base64,XXXX", não o
  // "data:application/pdf;base64,XXXX" mais comum) ou o base64 puro.
  const base64Limpo = String(pdfBase64).replace(/^data:.*?;base64,/, '');

  enviarEmailGenerico(
    destinatarios,
    assunto || 'Folha de Ponto - Cacau Show',
    mensagem || 'Segue em anexo a folha de ponto do período.',
    null,
    [{
      filename: nomeArquivo || 'folha-de-ponto.pdf',
      content: base64Limpo,
      encoding: 'base64'
    }]
  )
    .then(() => {
      registrarLog(null, 'ENVIO_FOLHA_PONTO', `Folha de ponto enviada para ${destinatarios.join(', ')}`, remetente || 'Sistema');
      res.json({ success: true, destinatarios });
    })
    .catch(err => {
      console.error('Erro ao enviar folha de ponto por e-mail:', err);
      res.status(500).json({ error: err.message || 'Falha ao enviar o e-mail.' });
    });
});

module.exports = router;
