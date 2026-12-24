const { dbRunAsync } = require('../config/database');

const DIAS_RETENCAO_FOTO = 60;

/**
 * Apaga para sempre as fotos de envelope com mais de 60 dias. O registro (valores,
 * datas, status) continua. `dataOperacao` é texto ISO ("AAAA-MM-DD..."), então a
 * comparação de texto vale como comparação de datas; o LIKE deixa de fora qualquer
 * linha antiga em outro formato, que nunca é apagada por engano.
 */
async function apagarFotosAntigas(agora = new Date()) {
  const corte = new Date(agora.getTime() - DIAS_RETENCAO_FOTO * 24 * 3600 * 1000).toISOString().slice(0, 10);
  for (const tabela of ['registros', 'registros_fa']) {
    await dbRunAsync(
      `UPDATE ${tabela} SET fotoEnvelope = NULL WHERE fotoEnvelope IS NOT NULL AND dataOperacao LIKE '____-__-__%' AND dataOperacao < ?`,
      [corte]
    );
  }
  return { corte };
}

module.exports = { apagarFotosAntigas, DIAS_RETENCAO_FOTO };
