// Apuração determinística do ritmo da meta do dia (Meta Hora a Hora).
const { dbAllAsync, dbGetAsync } = require('../config/database');
const { OPERACOES_CONFIG_META, checkpointsDoDiaMeta } = require('../config/notifications');

function minutosDoHoraSlot(horaSlot) {
  const [h, m] = String(horaSlot || '').split(':').map(Number);
  if (Number.isNaN(h)) return null;
  return h * 60 + (m || 0);
}

const DIAS_SEMANA = ['Domingo', 'Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado'];
const nomeDiaSemana = d => DIAS_SEMANA[new Date(`${String(d).slice(0, 10)}T12:00:00Z`).getUTCDay()];

// --------------------------------------------------------------------------
// Apura o ritmo do dia até o intervalo que está por vir.
// --------------------------------------------------------------------------
async function apurarRitmo({ loja, data, horaSlot }) {
  const cfg = OPERACOES_CONFIG_META[loja];
  if (!cfg) throw new Error(`Operação "${loja}" não tem configuração de Meta Hora a Hora.`);

  const slotMin = minutosDoHoraSlot(horaSlot);
  const [fh, fm] = cfg.fechamento.split(':').map(Number);
  const fechamentoMin = fh * 60 + fm;

  const vendasHoje = await dbAllAsync(
    'SELECT horaslot AS "horaSlot", valor FROM metas_vendas WHERE operacao = ? AND data = ? ORDER BY horaslot ASC',
    [loja, data]
  );
  const vendido = (vendasHoje && vendasHoje.length > 0)
    ? Number(vendasHoje[vendasHoje.length - 1].valor) || 0
    : 0;

  const metaRow = await dbGetAsync(
    "SELECT valor FROM metas_diarias_lojas WHERE loja = ? AND data = ? AND origem IN ('diaria', 'manual')",
    [loja, data]
  );
  const meta = metaRow ? Number(metaRow.valor) || 0 : 0;

  const checkpoints = checkpointsDoDiaMeta(loja);
  const restantes = checkpoints.filter(c => c >= slotMin);
  const horasRestantes = restantes.length;

  const falta = meta > 0 ? Math.max(0, meta - vendido) : 0;
  const ritmoNecessario = (meta > 0 && horasRestantes > 0) ? falta / horasRestantes : 0;

  // Projeção pelo ritmo praticado até agora: quanto o dia fecharia se o
  // restante mantivesse a média das horas já registradas.
  const horasDecorridas = checkpoints.filter(c => c < slotMin).length;
  const mediaAtual = horasDecorridas > 0 ? vendido / horasDecorridas : 0;
  const projecao = vendido + mediaAtual * horasRestantes;

  // Melhor hora histórica: se as 20h costumam ser o pico desta loja neste dia
  // da semana, vale mencionar. Só entra com repetição suficiente.
  const diaSemana = nomeDiaSemana(data);
  const historico = await dbAllAsync(
    'SELECT horaslot AS "horaSlot", valor, data FROM metas_vendas WHERE operacao = ? AND data < ?',
    [loja, data]
  );
  const porHora = {};
  (historico || []).forEach(h => {
    if (nomeDiaSemana(h.data) !== diaSemana) return;
    const k = h.horaSlot;
    if (!porHora[k]) porHora[k] = { soma: 0, n: 0 };
    porHora[k].soma += Number(h.valor) || 0;
    porHora[k].n += 1;
  });
  const melhoresHoras = Object.entries(porHora)
    .filter(([, v]) => v.n >= 2)
    .map(([hora, v]) => ({ hora, media: v.soma / v.n }))
    .filter(h => restantes.includes(minutosDoHoraSlot(h.hora)))
    .sort((a, b) => b.media - a.media)
    .slice(0, 2);

  return {
    loja, data, horaSlot, diaSemana,
    vendido, meta, falta,
    temMeta: meta > 0,
    atingimento: meta > 0 ? vendido / meta : null,
    horasRestantes, horasDecorridas,
    ritmoNecessario, mediaAtual, projecao,
    projecaoBateMeta: meta > 0 ? projecao >= meta : null,
    melhoresHoras,
    fechamento: cfg.fechamento
  };
}

module.exports = { apurarRitmo };
