// ==========================================================================
// ROTAS DE IA
// ==========================================================================
// Todos os endpoints aqui são de LEITURA e SUGESTÃO: nenhum escreve em tabela
// de negócio. A IA analisa e propõe; quem confirma é o usuário, pela tela que
// já existe. Ver services/ia.js para as regras da camada.
// ==========================================================================

const express = require('express');
const router = express.Router();

const { iaHabilitada, PROVEDOR } = require('../services/ia');
const { gerarBriefing } = require('../services/ia-briefing');
const { gerarAvisoCopiloto } = require('../services/ia-copiloto');

// Diagnóstico: permite conferir se a chave está configurada no ambiente sem
// expor o valor dela.
router.get('/ia/status', (req, res) => {
  res.json({
    habilitada: iaHabilitada(),
    provedor: PROVEDOR,
    modelo: process.env.GEMINI_MODEL || null
  });
});

// --------------------------------------------------------------------------
// ITEM 2 — Briefing diário do gestor (Owner e Líder de Operação)
// GET /api/ia/briefing[?data=YYYY-MM-DD][&forcar=true]
// --------------------------------------------------------------------------
router.get('/ia/briefing', async (req, res) => {
  const { data, forcar } = req.query;

  if (data && !/^\d{4}-\d{2}-\d{2}$/.test(data)) {
    return res.status(400).json({ error: 'Data deve estar no formato YYYY-MM-DD.' });
  }

  try {
    const resultado = await gerarBriefing({ dataRef: data || null, forcar: forcar === 'true' });
    res.json(resultado);
  } catch (err) {
    console.error('[IA Briefing] Erro:', err);
    res.status(500).json({ error: err.message });
  }
});

// --------------------------------------------------------------------------
// ITEM 6 — Copiloto Meta Hora a Hora
// GET /api/ia/copiloto?loja=Marambaia&horaSlot=15:00[&data=YYYY-MM-DD]
//
// O disparo automático acontece no cron de server.js, 10 minutos antes de
// cada intervalo. Este endpoint serve para a consultora consultar o ritmo
// sob demanda, dentro do app.
// --------------------------------------------------------------------------
router.get('/ia/copiloto', async (req, res) => {
  const { loja, horaSlot, data } = req.query;

  if (!loja || !horaSlot) {
    return res.status(400).json({ error: 'Parâmetros "loja" e "horaSlot" são obrigatórios.' });
  }
  if (!/^\d{2}:\d{2}$/.test(horaSlot)) {
    return res.status(400).json({ error: 'horaSlot deve estar no formato HH:MM.' });
  }
  if (data && !/^\d{4}-\d{2}-\d{2}$/.test(data)) {
    return res.status(400).json({ error: 'Data deve estar no formato YYYY-MM-DD.' });
  }

  try {
    const { agoraBrasilMeta } = require('../config/notifications');
    const resultado = await gerarAvisoCopiloto({
      loja,
      data: data || agoraBrasilMeta().data,
      horaSlot
    });
    res.json(resultado);
  } catch (err) {
    console.error('[IA Copiloto] Erro:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
