// ==========================================================================
// ITEM 2 — BRIEFING DIÁRIO DO GESTOR (Owner e Líder de Operação)
// ==========================================================================
// Consolida numa única leitura o que hoje exige abrir cinco telas: quanto
// cada loja vendeu contra a meta e envelopes parados. A IA recebe tudo apurado e escreve
// o resumo executivo — a apuração é toda em JS.
// ==========================================================================

const { dbAllAsync } = require('../config/database');
const { gerarJSON, comCache, iaHabilitada, IAIndisponivelError } = require('./ia');
const LOJAS_CACAU = ['Marambaia', 'Icoaraci'];

const reais = n => `R$ ${Number(n || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function hojeBrasil() {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const o = {};
  p.forEach(x => { o[x.type] = x.value; });
  return `${o.year}-${o.month}-${o.day}`;
}

function somarDias(dataISO, dias) {
  const d = new Date(`${dataISO}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

// --------------------------------------------------------------------------
// Apuração
// --------------------------------------------------------------------------
async function apurar(dataRef) {
  const ontem = somarDias(dataRef, -1);

  // Faturamento por loja: metas_vendas armazena a venda acumulada do dia até aquele horário.
  // Por operação, adotamos o valor faturado no último horário registrado (loja aberta), não a soma dos lançamentos.
  const vendas = await dbAllAsync(
    'SELECT operacao, valor, horaslot FROM metas_vendas WHERE data = ? ORDER BY horaslot ASC',
    [ontem]
  );
  const vendasPorLoja = {};
  (vendas || []).forEach(v => {
    if (!vendasPorLoja[v.operacao]) {
      vendasPorLoja[v.operacao] = { total: 0, checkins: 0 };
    }
    // O valor do último horário lançado da loja é a venda acumulada do dia
    vendasPorLoja[v.operacao].total = Number(v.valor) || 0;
    vendasPorLoja[v.operacao].checkins += 1;
  });

  // Meta do dia: só 'diaria' e 'manual' valem como meta do dia. 'mensal'
  // guarda o total do mês na linha do dia 1 e infla o comparativo se entrar.
  const metas = await dbAllAsync(
    "SELECT loja, valor FROM metas_diarias_lojas WHERE data = ? AND origem IN ('diaria', 'manual')",
    [ontem]
  );
  const metaPorLoja = {};
  (metas || []).forEach(m => { metaPorLoja[m.loja] = Number(m.valor) || 0; });

  const lojas = LOJAS_CACAU.map(loja => {
    const v = vendasPorLoja[loja] || { total: 0, checkins: 0 };
    const meta = metaPorLoja[loja] || 0;
    return {
      loja,
      faturamento: v.total,
      checkins: v.checkins,
      meta,
      atingimento: meta > 0 ? v.total / meta : null,
      diferenca: meta > 0 ? v.total - meta : null
    };
  });

  // Envelopes aguardando retirada há mais de um dia — dinheiro parado na loja.
  const envelopes = await dbAllAsync(
    `SELECT loja, dataOperacao, valorEnvelope FROM registros
     WHERE deletadoEm IS NULL AND status = 'aguardando_retirada'`
  );
  const envelopesPendentes = (envelopes || []).map(e => ({
    loja: e.loja,
    data: String(e.dataOperacao ?? e.dataoperacao ?? '').slice(0, 10),
    valor: Number(e.valorEnvelope ?? e.valorenvelope) || 0
  })).filter(e => e.data && e.data < dataRef);

  const totalFaturado = lojas.reduce((s, l) => s + l.faturamento, 0);
  const totalMeta = lojas.reduce((s, l) => s + l.meta, 0);

  return {
    dataRef, ontem,
    lojas, totalFaturado, totalMeta,
    atingimentoGeral: totalMeta > 0 ? totalFaturado / totalMeta : null,
    envelopesPendentes,
    valorEnvelopesPendentes: envelopesPendentes.reduce((s, e) => s + e.valor, 0)
  };
}

const SISTEMA_BRIEFING = `Você é o analista de operações de uma rede com 2 lojas Cacau Show (Marambaia e Icoaraci) em Belém/PA 
Escreve o briefing matinal para o Owner e o Líder de Operação.

Tom: objetivo e executivo. Quem lê tem 60 segundos e precisa saber o que fazer hoje.
Português do Brasil.

Regras inegociáveis:
- Use SOMENTE os números fornecidos. Nunca calcule, projete ou invente valores.
- Priorize por impacto financeiro: o que custa mais dinheiro vem primeiro.
- Toda recomendação precisa ser acionável hoje e citar um número.
- Não use nomes de campos técnicos, chaves de banco nem termos em inglês.
- Se algo estiver bom, diga em uma linha e siga — o briefing existe para o que precisa de ação.`;

const FORMATO_BRIEFING = {
  manchete: 'a frase mais importante do dia, com número',
  vendas: 'leitura do desempenho das lojas contra a meta',
  alertas: ['alerta financeiro ou operacional que precisa de ação, com valor'],
  prioridades: ['a coisa mais importante a fazer hoje', 'a segunda', 'a terceira'],
  fechamento: 'uma frase curta de contexto'
};

function briefingFallback(d) {
  const alertas = [];
  if (d.envelopesPendentes.length > 0) {
    alertas.push(`${d.envelopesPendentes.length} envelope(s) aguardando retirada, somando ${reais(d.valorEnvelopesPendentes)}.`);
  }
  if (alertas.length === 0) alertas.push('Nenhum alerta financeiro em aberto.');

  const abaixo = d.lojas.filter(l => l.atingimento !== null && l.atingimento < 1);

  return {
    manchete: d.totalMeta > 0
      ? `Ontem as lojas faturaram ${reais(d.totalFaturado)} de uma meta de ${reais(d.totalMeta)} (${(d.atingimentoGeral * 100).toFixed(1)}%).`
      : `Ontem as lojas faturaram ${reais(d.totalFaturado)}. Não havia meta diária cadastrada.`,
    vendas: d.lojas.map(l =>
      `${l.loja}: ${reais(l.faturamento)}${l.meta > 0 ? ` de ${reais(l.meta)} (${(l.atingimento * 100).toFixed(1)}%)` : ' (sem meta cadastrada)'}`
    ).join(' | '),
    alertas,
    prioridades: [
      abaixo.length > 0
        ? `Acompanhar de perto ${abaixo.map(l => l.loja).join(', ')} — ficaram abaixo da meta ontem.`
        : 'Manter o ritmo das lojas, todas dentro da meta.',
      d.envelopesPendentes.length > 0 ? 'Providenciar a retirada dos envelopes pendentes.' : 'Sem envelopes pendentes.'
    ],
    fechamento: '',
    _fonte: 'fallback'
  };
}

async function gerarBriefing({ dataRef = null, forcar = false } = {}) {
  const data = dataRef || hojeBrasil();
  const dados = await apurar(data);

  if (!iaHabilitada()) {
    return { dados, briefing: briefingFallback(dados) };
  }

  const produtor = async () => {
    const linhasLojas = dados.lojas.map(l =>
      l.meta > 0
        ? `  - ${l.loja}: vendeu ${reais(l.faturamento)} de uma meta de ${reais(l.meta)} (${(l.atingimento * 100).toFixed(1)}% da meta, diferença de ${reais(l.diferenca)}), com ${l.checkins} intervalos registrados.`
        : `  - ${l.loja}: vendeu ${reais(l.faturamento)} em ${l.checkins} intervalos registrados. Não havia meta diária cadastrada.`
    ).join('\n');

    const prompt = `Escreva o briefing matinal de ${data}, cobrindo o desempenho do dia anterior (${dados.ontem}).

VENDAS DE ONTEM POR LOJA:
${linhasLojas}
  Total: ${reais(dados.totalFaturado)} de uma meta somada de ${reais(dados.totalMeta)}${dados.atingimentoGeral !== null ? ` (${(dados.atingimentoGeral * 100).toFixed(1)}%)` : ''}.

ENVELOPES AGUARDANDO RETIRADA: ${dados.envelopesPendentes.length}, somando ${reais(dados.valorEnvelopesPendentes)}.

Liste de 2 a 4 alertas e exatamente 3 prioridades para hoje.`;

    const r = await gerarJSON(prompt, {
      sistema: SISTEMA_BRIEFING,
      formato: FORMATO_BRIEFING,
      temperatura: 0.4,
      maxTokens: 2000
    });
    return { ...r, _fonte: 'ia' };
  };

  try {
    // Cache até o fim do dia: o briefing é do dia e só muda se os dados
    // mudarem — `forcar` regenera sob demanda pelo botão da tela.
    const briefing = forcar
      ? await produtor()
      : await comCache(`briefing:${data}`, 12 * 3600, produtor);
    return { dados, briefing };
  } catch (err) {
    if (err instanceof IAIndisponivelError) {
      console.warn('[IA Briefing] Caindo no fallback:', err.message);
      return { dados, briefing: briefingFallback(dados) };
    }
    throw err;
  }
}

module.exports = { gerarBriefing, apurar, hojeBrasil };
