// Login de teste: cadastra o colaborador e emite uma sessão do servidor para ele.
// Chame depois do initDb.
const { db } = require('../../config/database');
const { criarSessao } = require('../../routes/middleware/sessao');

const run = (sql, params = []) => new Promise((resolve, reject) => db.run(sql, params, (e) => (e ? reject(e) : resolve())));

async function logar(nome, role = 'owner') {
  await run("INSERT OR REPLACE INTO colaboradores (nome, role, criadoEm) VALUES (?, ?, 'x')", [nome, role]);
  return new Promise((resolve, reject) => criarSessao(nome, (e, token) => (e ? reject(e) : resolve(token))));
}

async function deslogar(...nomes) {
  for (const nome of nomes) {
    await run('DELETE FROM sessoes_auth WHERE usuario = ?', [nome]);
    await run('DELETE FROM colaboradores WHERE nome = ?', [nome]);
  }
}

const bearer = (token) => ({ Authorization: `Bearer ${token}` });

module.exports = { logar, deslogar, bearer };
