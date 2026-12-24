const crypto = require('crypto');
const { db } = require('../../config/database');

// Sessão do servidor para as rotas da API. Antes as rotas
// confiavam no nome enviado pelo navegador (actorUsuario / ?usuario=). Aqui o
// servidor passa a emitir um token (PIN certo ou ticket do Hub de Gestão) e a
// descobrir sozinho quem está chamando e com qual papel — o papel sempre vem do
// banco (colaboradores), nunca do cliente. Nada aqui lê, grava ou apaga PIN.
const SESSAO_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// Sessão é obrigatória por padrão. CACAU_EXIGIR_SESSAO=0 é a chave de emergência que volta ao
// comportamento antigo (rotas abertas e nome informado pelo cliente).
const sessaoObrigatoria = () => process.env.CACAU_EXIGIR_SESSAO !== '0';

// Papel do extinto módulo FaçaAmigos: a linha continua no banco, mas não dá acesso a nada.
const PAPEL_EXTINTO = 'consultora_fa';

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

function criarSessao(usuario, cb) {
  const token = crypto.randomBytes(32).toString('hex');
  const agora = Date.now();
  db.run('DELETE FROM sessoes_auth WHERE expira_em < ?', [new Date(agora).toISOString()], () => {
    db.run(
      'INSERT INTO sessoes_auth (token_hash, usuario, criado_em, expira_em) VALUES (?, ?, ?, ?)',
      [hashToken(token), usuario, new Date(agora).toISOString(), new Date(agora + SESSAO_TTL_MS).toISOString()],
      (err) => cb(err, err ? null : token),
    );
  });
}

// cb(err, { usuario, role } | null). null = sem token, token desconhecido ou expirado.
function lerSessao(req, cb) {
  const m = /^Bearer\s+([a-f0-9]{64})$/i.exec(String(req.headers.authorization || ''));
  if (!m) return cb(null, null);
  db.get(
    `SELECT s.usuario AS usuario, s.expira_em AS expira_em, c.nome AS nome, c.role AS role, c.ativo AS ativo
       FROM sessoes_auth s LEFT JOIN colaboradores c ON c.nome = s.usuario
      WHERE s.token_hash = ?`,
    [hashToken(m[1])],
    (err, row) => {
      if (err) return cb(err);
      if (!row || new Date(row.expira_em).getTime() < Date.now()) return cb(null, null);
      if (row.ativo !== null && row.ativo !== undefined && Number(row.ativo) === 0) return cb(null, null); // desligado pelo Hub: a sessão deixa de valer
      if (row.role === PAPEL_EXTINTO) return cb(null, null);
      // Sem cadastro em colaboradores não há sessão (nome inventado ou pessoa excluída).
      if (row.nome === null || row.nome === undefined) return cb(null, null);
      cb(null, { usuario: row.usuario, role: row.role || null });
    },
  );
}

// Exige sessão válida com um dos papéis, mesmo com CACAU_EXIGIR_SESSAO=0: é para as rotas
// que já exigiam sessão antes.
function exigirSessao(roles) {
  return (req, res, next) => {
    lerSessao(req, (err, sessao) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!sessao) return res.status(401).json({ error: 'Sessão expirada. Entre novamente.' });
      if (!roles.includes(sessao.role)) return res.status(403).json({ error: 'Acesso negado.' });
      req.sessao = sessao;
      next();
    });
  };
}

// false = há sessão, a exigência está ligada e o papel dela não está na lista.
const papelPermitido = (req, roles) => !roles || !req.sessao || !sessaoObrigatoria() || roles.includes(req.sessao.role);

// Guarda padrão das rotas: qualquer sessão válida ou, se `roles` vier, só esses papéis.
// Com CACAU_EXIGIR_SESSAO=0 passa sem sessão (`req.sessao` nulo) e não confere papel.
function exigirLogin(roles) {
  return (req, res, next) => {
    lerSessao(req, (err, sessao) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!sessao && sessaoObrigatoria()) return res.status(401).json({ error: 'Sessão expirada. Entre novamente.' });
      req.sessao = sessao;
      if (!papelPermitido(req, roles)) return res.status(403).json({ error: 'Acesso negado.' });
      next();
    });
  };
}

// Autoria: com sessão vale o nome que o servidor conhece, não o que o cliente mandou.
const autor = (req, informado) => (req.sessao ? req.sessao.usuario : informado);

// Revoga as sessões de um usuário (troca ou reset de PIN, desativação). `manter` é o request
// cuja sessão sobrevive: quem troca o próprio PIN não é deslogado.
function encerrarSessoes(usuario, manter, cb) {
  const m = manter && /^Bearer\s+([a-f0-9]{64})$/i.exec(String(manter.headers.authorization || ''));
  db.run(
    'DELETE FROM sessoes_auth WHERE usuario = ? AND token_hash <> ?',
    [String(usuario).trim(), m ? hashToken(m[1]) : ''],
    (err) => cb(err || null),
  );
}

module.exports = {
  PAPEL_EXTINTO, criarSessao, lerSessao, exigirSessao, exigirLogin, papelPermitido,
  sessaoObrigatoria, autor, encerrarSessoes,
};
