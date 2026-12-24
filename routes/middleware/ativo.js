const { db } = require('../../config/database');
const { PAPEL_EXTINTO } = require('./sessao');

// Colaborador desligado (pelo Hub ou pelo owner) tem colaboradores.ativo = 0; NULL conta como ativo.
// Nomes que não existem na tabela também contam como ativos: aqui só se barra quem foi desligado
// e quem só tinha o papel do extinto módulo FaçaAmigos.
function nomesInativos(nomes, cb) {
  const lista = [...new Set((nomes || []).map(n => String(n || '').trim()).filter(Boolean))];
  if (lista.length === 0) return cb(null, new Set());
  const marcas = lista.map(() => '?').join(', ');
  db.all(`SELECT nome FROM colaboradores WHERE (ativo = 0 OR role = ?) AND nome IN (${marcas})`, [PAPEL_EXTINTO, ...lista], (err, rows) => {
    if (err) return cb(err);
    cb(null, new Set((rows || []).map(r => r.nome)));
  });
}

module.exports = { nomesInativos };
