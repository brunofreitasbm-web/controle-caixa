const express = require('express');
const { validarDataUrl } = require('../config/data-url');
const router = express.Router();
const { db, normalizeRow, dbGetAsync } = require('../config/database');
const { registrarLog } = require('../config/logger');
const { notificacoesEventosAtivas, obterEmailsDestinatarios, enviarEmailNotificacao, enviarEmailGenerico, enviarNotificacaoPush, enviarNotificacaoAbertura, enviarNotificacaoFechamento, enviarTelegramEvento, normalizarNomeLoja } = require('../config/notifications');
const { publish } = require('../config/realtime');
const { aguardarPendentes: aguardarTelegram } = require('../services/telegram');

// A foto do envelope é base64 e pesa MUITO (é por isso que o express.json está
// com limit de 15mb). Ela nunca vai no evento de tempo real — o cliente que
// precisar da imagem busca o registro sob demanda.
function semFoto(registro) {
  if (!registro || typeof registro !== 'object') return registro;
  const { fotoEnvelope, ...resto } = registro;
  return { ...resto, temFoto: !!fotoEnvelope };
}

function escapeHtml(str) {
  if (typeof str !== 'string') return String(str || '');
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

// Colunas da listagem sem fotoEnvelope (base64, pode pesar MBs por linha) —
// a lista só precisa saber SE existe foto (temFoto); a imagem em si é
// buscada sob demanda pelo front em /registros/:id/foto, só das linhas que
// o usuário está de fato vendo na tela (ver fotoCelula()/carregarFotosLazy
// em webapp/app.js).
const COLUNAS_REGISTRO_SEM_FOTO = `
  id, consultor, loja, tipoOperacao, dataOperacao, fundoCaixa, valorEnvelope,
  valorFaturado, sangria, sangriaMotivo, observacoes,
  (fotoEnvelope IS NOT NULL) AS "temFoto",
  status, dataRetirada, retiradoPor, confirmadoPorApp, autorizadoPor,
  mensagemGerada, criadoEm, deletadoEm
`;

const COLUNAS_PERMITIDAS = new Set([
  'consultor', 'loja', 'tipoOperacao', 'dataOperacao', 'fundoCaixa',
  'valorEnvelope', 'valorFaturado', 'sangria', 'sangriaMotivo',
  'observacoes', 'fotoEnvelope', 'status', 'dataRetirada', 'retiradoPor',
  'confirmadoPorApp', 'autorizadoPor', 'mensagemGerada', 'criadoEm', 'deletadoEm'
]);


// Janela de leitura: com ?desde=AAAA-MM-DD devolve só os registros desde essa
// data. Envelopes ainda "aguardando_retirada" entram SEMPRE, por mais antigos
// que sejam (regra de negócio: não podem sumir da fila de retirada). Sem
// ?desde o comportamento é o de sempre (tabela inteira). Existe para o
// carregamento inicial do app não puxar o histórico completo do banco a cada
// abertura (egress do Supabase).
function janelaRegistros(req) {
  const desde = String(req.query.desde || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(desde)) return { sql: '', params: [] };
  return { sql: " AND (dataOperacao >= ? OR status = 'aguardando_retirada')", params: [desde] };
}

// 3. Obter todos os registros (ou a janela ?desde=)
router.get('/registros', (req, res) => {
  const janela = janelaRegistros(req);
  db.all(`SELECT ${COLUNAS_REGISTRO_SEM_FOTO} FROM registros WHERE deletadoEm IS NULL${janela.sql} ORDER BY dataOperacao DESC`, janela.params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    const normalized = (rows || []).map(normalizeRow);
    const result = normalized.map(r => ({
      ...r,
      mensagemGerada: !!r.mensagemGerada
    }));
    res.json(result);
  });
});

// Foto de um registro específico.
// Os eventos de tempo real não carregam a foto (base64 pesado); quem receber um
// registro novo pelo canal busca a imagem aqui, só daquele registro.
router.get('/registros/:id/foto', (req, res) => {
  db.get('SELECT fotoEnvelope FROM registros WHERE id = ?', [req.params.id], (err, row) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!row) return res.status(404).json({ error: 'Registro não encontrado.' });
    res.json({ fotoEnvelope: normalizeRow(row).fotoEnvelope || null });
  });
});



// Dispara as notificações do registro e só resolve depois de a tentativa de
// e-mail ter de fato terminado (sucesso ou falha).
//
// Importante: em produção este backend roda como função serverless na
// Vercel (ver api/index.js + vercel.json) — o processo não continua vivo
// depois que a resposta HTTP é enviada, então qualquer envio "fire-and-
// forget" disparado sem await corre risco real de ser cortado no meio antes
// de completar. Foi assim que o e-mail de Fechamento (que faz mais
// round-trips assíncronos que o de Abertura, por causa do cálculo de Meta do
// Dia) ficou intermitente: a rota respondia e o processo podia ser suspenso
// antes do e-mail terminar de ser enviado. Por isso a rota abaixo aguarda
// esta função inteira antes de chamar res.json().
async function dispararNotificacoesRegistro(r) {
  if (r.tipoOperacao === 'Abertura') {
    const prevRow = await dbGetAsync(
      `SELECT fundoCaixa FROM registros WHERE loja = ? AND tipoOperacao = 'Fechamento' AND deletadoEm IS NULL ORDER BY dataOperacao DESC, criadoEm DESC LIMIT 1`,
      [r.loja]
    ).catch(() => null);

    let fundoPrevisto = null;
    let diferenca = 0;
    if (prevRow && prevRow.fundoCaixa !== null && prevRow.fundoCaixa !== undefined) {
      fundoPrevisto = Number(prevRow.fundoCaixa || 0);
      diferenca = Number(r.fundoCaixa || 0) - fundoPrevisto;
    }

    await enviarNotificacaoAbertura(r.loja, r.consultor, r.fundoCaixa, 'Cacau Show', fundoPrevisto, diferenca);

    if (diferenca !== 0 && fundoPrevisto !== null) {
      const tipoDiffTg = diferenca > 0 ? 'Sobra' : 'Falta';
      const brl = (v) => 'R$ ' + Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 });
      enviarTelegramEvento(`⚠️ Divergência na Abertura de Caixa - ${r.loja}`, '', null, {
        tipo: 'divergencia_caixa', loja: r.loja, sistema: 'Cacau Show',
        campos: [
          ['Responsável', r.consultor || 'Operador'],
          ['Fundo contado', brl(r.fundoCaixa)],
          ['Fundo previsto', brl(fundoPrevisto)],
          [tipoDiffTg, brl(Math.abs(diferenca)), '⚠️'],
          ['Justificativa', r.observacoes || null]
        ]
      });
      await new Promise((resolve) => {
        obterEmailsDestinatarios('divergencia_caixa', (targetEmails) => {
          if (!targetEmails || targetEmails.length === 0) return resolve();
          const diferencaAbs = Math.abs(diferenca).toLocaleString('pt-BR', { minimumFractionDigits: 2 });
          const tipoDiff = diferenca > 0 ? 'sobra' : 'falta';
          const subject = `⚠️ Divergência na Abertura de Caixa - Loja ${r.loja} (Cacau Show)`;
          const bodyText = `Divergência detectada na abertura da loja ${r.loja} (${r.consultor}): Fundo contado R$ ${Number(r.fundoCaixa||0).toFixed(2)} vs previsto R$ ${fundoPrevisto.toFixed(2)} (${tipoDiff} de R$ ${diferencaAbs}).`;
          const bodyHtml = `
            <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif; max-width:500px; padding:20px; border:1px solid #fee2e2; border-radius:10px; background:#fff5f5;">
              <h3 style="color:#dc2626; margin-top:0;">⚠️ Divergência na Abertura de Caixa — ${escapeHtml(r.loja)}</h3>
              <p>Foi registrada uma <strong>${tipoDiff}</strong> no fundo de caixa da unidade Cacau Show <strong>${escapeHtml(r.loja)}</strong>.</p>
              <ul>
                <li><strong>Consultor(a):</strong> ${escapeHtml(r.consultor || 'Operador')}</li>
                <li><strong>Fundo Contado na Abertura:</strong> R$ ${Number(r.fundoCaixa || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</li>
                <li><strong>Fundo Previsto (Fechamento Anterior):</strong> R$ ${fundoPrevisto.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</li>
                <li><strong>Diferença (${tipoDiff}):</strong> <span style="color:#dc2626; font-weight:bold;">R$ ${diferencaAbs}</span></li>
              </ul>
              ${r.observacoes ? `<p><strong>Justificativa/Observações:</strong> ${escapeHtml(r.observacoes)}</p>` : ''}
            </div>
          `;
          enviarEmailGenerico(targetEmails, subject, bodyText, bodyHtml)
            .catch(e => console.error('Erro ao enviar email divergencia abertura CS:', e))
            .then(resolve);
        });
      });
    }
  } else if (r.tipoOperacao === 'Fechamento') {
    await enviarNotificacaoFechamento(r.loja, r.consultor, r.valorFaturado, null, null, r.valorEnvelope, 'Cacau Show', r.fundoCaixa, r.fotoEnvelope, r.observacoes);

    if (r.valorEnvelope) {
      const row = await dbGetAsync(
        `SELECT SUM(valorEnvelope) as total FROM registros WHERE loja = ? AND status = 'aguardando_retirada'`,
        [r.loja]
      ).catch(() => null);

      if (row && row.total >= 1000) {
        await enviarEmailNotificacao(r.loja, r.valorEnvelope, row.total, r.consultor);
        const totalFmt = `R$ ${row.total.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`;
        enviarNotificacaoPush(
          `🚨 ${r.loja}-Cacau Show`,
          `${totalFmt} em dinheiro, recomendo retirar!`,
          null, null, null, true
        );
        enviarTelegramEvento(`🚨 ${r.loja}-Cacau Show`, '', null, {
          tipo: 'envelopes_acumulados', loja: r.loja, sistema: 'Cacau Show',
          campos: [
            ['Último envelope', `R$ ${Number(r.valorEnvelope).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`],
            ['Total acumulado', totalFmt],
            ['Ação', 'Recomendo retirar o dinheiro', '👉']
          ]
        });
      }
    }
  }
}

// Foto do envelope: opcional, mas se vier tem que ser data URL de imagem
// permitida (webp/jpeg/png) dentro do teto. Retorna a mensagem de erro ou null.
function erroFotoEnvelope(r) {
  if (!r || r.fotoEnvelope === undefined || r.fotoEnvelope === null || r.fotoEnvelope === '') return null;
  const v = validarDataUrl(r.fotoEnvelope);
  return v.ok ? null : `fotoEnvelope: ${v.error}`;
}

// Inserir registro
router.post('/registros', (req, res) => {
  const r = req.body;
  const fotoErr = erroFotoEnvelope(r);
  if (fotoErr) return res.status(400).json({ error: fotoErr });
  if (r.loja) r.loja = normalizarNomeLoja(r.loja);
  db.run(
    `INSERT INTO registros (
      id, consultor, loja, tipoOperacao, dataOperacao, fundoCaixa, valorEnvelope,
      valorFaturado, sangria, sangriaMotivo,
      observacoes, fotoEnvelope, status, dataRetirada, retiradoPor, confirmadoPorApp,
      autorizadoPor, mensagemGerada, criadoEm
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      r.id, r.consultor, r.loja, r.tipoOperacao, r.dataOperacao, r.fundoCaixa, r.valorEnvelope,
      r.valorFaturado, r.sangria, r.sangriaMotivo || null,
      r.observacoes, r.fotoEnvelope, r.status, r.dataRetirada, r.retiradoPor, r.confirmadoPorApp,
      r.autorizadoPor, r.mensagemGerada ? 1 : 0, r.criadoEm
    ],
    async function(err) {
      if (err) return res.status(500).json({ error: err.message });

      try {
        await dispararNotificacoesRegistro(r);
      } catch (notifErr) {
        console.error('Erro ao disparar notificações do registro:', notifErr);
      }
      await aguardarTelegram();

      const usuarioLog = req.query.usuario || r.consultor || 'Desconhecido';
      registrarLog(r.id, 'CREATE', `Registro criado: ${r.tipoOperacao} (${r.loja}) - R$ ${r.fundoCaixa}`, usuarioLog);
      publish('registro.criado', semFoto(r), { origem: req.query.clientId, usuario: usuarioLog });

      res.json({ success: true, id: r.id });
    }
  );
});

// Atualizar registro
router.put('/registros/:id', (req, res) => {
  const { id } = req.params;
  const r = req.body;
  const fotoErr = erroFotoEnvelope(r);
  if (fotoErr) return res.status(400).json({ error: fotoErr });
  
  const fields = [];
  const values = [];
  
  Object.keys(r).forEach(key => {
    if (key === 'id' || !COLUNAS_PERMITIDAS.has(key)) return;
    // Exclusão lógica só pelo DELETE (que confere quem pede); nunca por edição genérica.
    if (key === 'deletadoEm') return;
    fields.push(`${key} = ?`);
    if (key === 'mensagemGerada') {
      values.push(r[key] ? 1 : 0);
    } else {
      values.push(r[key]);
    }
  });
  
  if (fields.length === 0) {
    return res.status(400).json({ error: 'Nenhum campo para atualizar' });
  }
  
  values.push(id);
  
  const sql = `UPDATE registros SET ${fields.join(', ')} WHERE id = ?`;
  
  db.run(sql, values, function(err) {
    if (err) return res.status(500).json({ error: err.message });
    
    const usuarioLog = req.query.usuario || 'Desconhecido';
    registrarLog(id, 'UPDATE', `Registro atualizado: ${Object.keys(r).join(', ')}`, usuarioLog);
    publish('registro.alterado', { id, campos: semFoto(r) }, { origem: req.query.clientId, usuario: usuarioLog });

    res.json({ success: true });
  });
});

// Excluir registro
router.delete('/registros/:id', (req, res) => {
  const { id } = req.params;
  const { usuario } = req.query;
  
  if (usuario !== 'Bruno') {
    return res.status(403).json({ error: 'Permissão negada. Somente o Bruno pode excluir registros.' });
  }

  const agora = new Date().toISOString();
  db.run('UPDATE registros SET deletadoEm = ? WHERE id = ?', [agora, id], function(err) {
    if (err) return res.status(500).json({ error: err.message });
    
    registrarLog(id, 'DELETE', `Registro removido logicamente.`, usuario);
    publish('registro.excluido', { id, deletadoEm: agora }, { origem: req.query.clientId, usuario });

    res.json({ success: true });
  });
});

// ==========================================================================
// REGISTROS FAÇAAMIGOS (registros_fa)
// ==========================================================================

// Obter todos os registros FA
router.get('/registros-fa', (req, res) => {
  const janela = janelaRegistros(req);
  db.all(`SELECT ${COLUNAS_REGISTRO_SEM_FOTO} FROM registros_fa WHERE deletadoEm IS NULL${janela.sql} ORDER BY dataOperacao DESC`, janela.params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    const normalized = (rows || []).map(normalizeRow);
    const result = normalized.map(r => ({
      ...r,
      mensagemGerada: !!r.mensagemGerada
    }));
    res.json(result);
  });
});

// Foto de um registro FA específico
router.get('/registros-fa/:id/foto', (req, res) => {
  db.get('SELECT fotoEnvelope FROM registros_fa WHERE id = ?', [req.params.id], (err, row) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!row) return res.status(404).json({ error: 'Registro FA não encontrado.' });
    res.json({ fotoEnvelope: normalizeRow(row).fotoEnvelope || null });
  });
});

// Inserir registro FA
router.post('/registros-fa', (req, res) => {
  const r = req.body;
  const fotoErr = erroFotoEnvelope(r);
  if (fotoErr) return res.status(400).json({ error: fotoErr });
  if (r.loja) r.loja = normalizarNomeLoja(r.loja);
  db.run(
    `INSERT INTO registros_fa (
      id, consultor, loja, tipoOperacao, dataOperacao, fundoCaixa, valorEnvelope,
      valorFaturado, sangria, sangriaMotivo,
      observacoes, fotoEnvelope, status, dataRetirada, retiradoPor, confirmadoPorApp,
      autorizadoPor, mensagemGerada, criadoEm
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      r.id, r.consultor, r.loja, r.tipoOperacao, r.dataOperacao, r.fundoCaixa, r.valorEnvelope,
      r.valorFaturado, r.sangria, r.sangriaMotivo || null,
      r.observacoes, r.fotoEnvelope, r.status, r.dataRetirada, r.retiradoPor, r.confirmadoPorApp,
      r.autorizadoPor, r.mensagemGerada ? 1 : 0, r.criadoEm || new Date().toISOString()
    ],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });

      const usuarioLog = req.query.usuario || r.consultor || 'Desconhecido';
      registrarLog(r.id, 'CREATE_FA', `Registro FA criado: ${r.tipoOperacao} (${r.loja})`, usuarioLog);
      publish('registroFa.criado', semFoto(r), { origem: req.query.clientId, usuario: usuarioLog });

      res.json({ success: true, id: r.id });
    }
  );
});

// Atualizar registro FA
router.put('/registros-fa/:id', (req, res) => {
  const { id } = req.params;
  const r = req.body;
  const fotoErr = erroFotoEnvelope(r);
  if (fotoErr) return res.status(400).json({ error: fotoErr });
  
  const fields = [];
  const values = [];
  
  Object.keys(r).forEach(key => {
    if (key === 'id' || !COLUNAS_PERMITIDAS.has(key)) return;
    fields.push(`${key} = ?`);
    if (key === 'mensagemGerada') {
      values.push(r[key] ? 1 : 0);
    } else {
      values.push(r[key]);
    }
  });
  
  if (fields.length === 0) {
    return res.status(400).json({ error: 'Nenhum campo para atualizar' });
  }
  
  values.push(id);
  
  const sql = `UPDATE registros_fa SET ${fields.join(', ')} WHERE id = ?`;
  
  db.run(sql, values, function(err) {
    if (err) return res.status(500).json({ error: err.message });
    
    const usuarioLog = req.query.usuario || 'Desconhecido';
    registrarLog(id, 'UPDATE_FA', `Registro FA atualizado: ${Object.keys(r).join(', ')}`, usuarioLog);
    publish('registroFa.alterado', { id, campos: semFoto(r) }, { origem: req.query.clientId, usuario: usuarioLog });

    res.json({ success: true });
  });
});

// Excluir registro FA
router.delete('/registros-fa/:id', (req, res) => {
  const { id } = req.params;
  const { usuario } = req.query;
  
  if (usuario !== 'Bruno') {
    return res.status(403).json({ error: 'Permissão negada. Somente o Bruno pode excluir registros.' });
  }

  const agora = new Date().toISOString();
  db.run('UPDATE registros_fa SET deletadoEm = ? WHERE id = ?', [agora, id], function(err) {
    if (err) return res.status(500).json({ error: err.message });
    
    registrarLog(id, 'DELETE_FA', `Registro FA removido logicamente.`, usuario);
    publish('registroFa.excluido', { id, deletadoEm: agora }, { origem: req.query.clientId, usuario });

    res.json({ success: true });
  });
});

module.exports = router;

