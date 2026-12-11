// Dedup atômico de disparos agendados (um envio por chave/período).
// INSERT ... ON CONFLICT DO UPDATE ... WHERE só assume a chave se ela não existe
// ou já expirou; RETURNING diz se esta chamada ganhou. Se o banco falhar,
// retorna false (NÃO dispara) para evitar reenvio a cada ping.
const { dbGetAsync } = require('../config/database');

async function marcarSeNovo(chave, ttlSegundos) {
  const agora = Date.now();
  try {
    const ganhou = await dbGetAsync(
      `INSERT INTO ia_cache (chave, valor, criadoEm, expiraEm) VALUES (?, ?, ?, ?)
       ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor, criadoEm = excluded.criadoEm, expiraEm = excluded.expiraEm
       WHERE ia_cache.expiraEm <= ?
       RETURNING chave`,
      [chave, '"marcado"', new Date().toISOString(), agora + ttlSegundos * 1000, agora]
    );
    return !!ganhou;
  } catch (err) {
    console.error('[Disparo] Falha ao marcar disparo (aviso NÃO enviado):', err.message);
    return false;
  }
}

module.exports = { marcarSeNovo };
