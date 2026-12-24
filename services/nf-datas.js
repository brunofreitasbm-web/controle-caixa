/**
 * Datas derivadas da conferência de NF-e, guardadas no `info` da nota. A tela
 * arquiva a nota 3 dias depois delas. Usado pelas rotas (routes/financeiro.js) e
 * pela migração única de notas antigas (config/database.js).
 */

/**
 * Data em que a nota "deu entrada" (todos os itens conferidos, sem faltas), mesmo
 * sem o botão "Concluir". `gravado` é o info que já está no banco: o cliente não
 * zera nem adianta a data.
 */
function marcarEntrada(info, produtos, gravado) {
  const entradaOk = Array.isArray(produtos) && produtos.length > 0 && produtos.every(p =>
    p.countedQty !== '' && p.countedQty !== undefined && p.countedQty !== null && Number(p.countedQty) >= Number(p.nfQty));
  if (entradaOk) info.entradaOkEm = (gravado && gravado.entradaOkEm) || new Date().toISOString();
  else delete info.entradaOkEm;
  return info;
}

const contagens = produtos => (Array.isArray(produtos) ? produtos : [])
  .map(p => `${p.code}:${p.countedQty === undefined || p.countedQty === null ? '' : p.countedQty}`).join('|');

/**
 * Data da última contagem: nota conferida com falta também é arquivada 3 dias depois dela.
 * Só muda quando alguma quantidade muda (ou na primeira vez).
 */
function marcarContagem(info, produtos, antes, gravado) {
  const temContagem = (Array.isArray(produtos) ? produtos : [])
    .some(p => p.countedQty !== '' && p.countedQty !== undefined && p.countedQty !== null);
  if (!temContagem) delete info.ultimaContagemEm;
  else if (contagens(produtos) !== antes || !(gravado && gravado.ultimaContagemEm)) info.ultimaContagemEm = new Date().toISOString();
  else info.ultimaContagemEm = gravado.ultimaContagemEm;
  return info;
}

module.exports = { marcarEntrada, marcarContagem, contagens };
