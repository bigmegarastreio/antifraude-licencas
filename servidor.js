'use strict';
/*
 * Servidor de Licenças — AntiFraude 99Food
 * Node.js usando SOMENTE módulos embutidos (http, crypto, fs, path).
 * Sem npm install. Rode com:  node servidor.js
 * Porta: variável PORT ou 8080.
 *
 * Rotas:
 *   POST /api/login      {usuario, senha}        -> login do cliente (extensão)
 *   POST /api/verificar  {token}                 -> licença ativa?
 *   POST /api/uso        {token, loja, entrou, recusou} -> registra rodada
 *   GET  /painel                                 -> painel do administrador
 *   POST /api/admin/status                       -> {temAdmin}
 *   POST /api/admin/setup    {usuario, senha}    -> cria o administrador (1ª vez)
 *   POST /api/admin/login    {usuario, senha}    -> login do administrador
 *   GET  /api/admin/clientes                     -> lista clientes + resumo
 *   POST /api/admin/clientes                     -> cria cliente
 *   PUT  /api/admin/clientes/:id                 -> edita cliente
 *   POST /api/admin/clientes/:id/renovar {dias}  -> soma dias na validade
 *   POST /api/admin/clientes/:id/alternar        -> ativa/desativa
 *   DELETE /api/admin/clientes/:id               -> exclui cliente
 *   (rotas /api/admin/* exigem o cabeçalho X-Admin-Token, obtido no login)
 */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORTA = process.env.PORT || 8090;
const ARQUIVO_DADOS = path.join(__dirname, 'dados.json');

// ---------------------------------------------------------------- banco (JSON)
function bancoVazio() {
  return { admin: null, clientes: [] };
}
function lerBanco() {
  try {
    const bruto = fs.readFileSync(ARQUIVO_DADOS, 'utf8');
    const dados = JSON.parse(bruto);
    if (!dados || typeof dados !== 'object') return bancoVazio();
    if (!Array.isArray(dados.clientes)) dados.clientes = [];
    return dados;
  } catch (e) {
    return bancoVazio();
  }
}
function salvarBanco(dados) {
  // Escrita segura: grava em arquivo temporário e renomeia por cima.
  const tmp = ARQUIVO_DADOS + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(dados, null, 2), 'utf8');
  fs.renameSync(tmp, ARQUIVO_DADOS);
}

// ---------------------------------------------------------------- senhas
function gerarHash(senha) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(senha), salt, 64).toString('hex');
  return { salt, hash };
}
function conferirSenha(senha, salt, hash) {
  try {
    const calculado = crypto.scryptSync(String(senha), salt, 64);
    const esperado = Buffer.from(hash, 'hex');
    return calculado.length === esperado.length &&
      crypto.timingSafeEqual(calculado, esperado);
  } catch (e) {
    return false;
  }
}

// ---------------------------------------------------------------- sessões (memória)
const sessoesCliente = new Map(); // token -> {clienteId, expiraEm}
const sessoesAdmin = new Map();   // token -> {expiraEm}
const DURACAO_CLIENTE_MS = 12 * 60 * 60 * 1000;      // 12 horas
const DURACAO_ADMIN_MS = 12 * 60 * 60 * 1000;        // 12 horas

function novoToken() {
  return crypto.randomBytes(32).toString('hex');
}
function sessaoClienteValida(token) {
  if (!token) return null;
  const s = sessoesCliente.get(token);
  if (!s) return null;
  if (Date.now() > s.expiraEm) { sessoesCliente.delete(token); return null; }
  return s;
}
function sessaoAdminValida(token) {
  if (!token) return false;
  const s = sessoesAdmin.get(token);
  if (!s) return false;
  if (Date.now() > s.expiraEm) { sessoesAdmin.delete(token); return false; }
  return true;
}

// ---------------------------------------------------------------- status da licença
function statusDoCliente(cliente) {
  if (!cliente.ativo) return { codigo: 'desativado', rotulo: 'Desativado' };
  const agora = Date.now();
  const vence = new Date(cliente.venceEm).getTime();
  if (isNaN(vence) || vence < agora) return { codigo: 'vencido', rotulo: 'Vencido' };
  const dias = Math.ceil((vence - agora) / (24 * 60 * 60 * 1000));
  if (dias <= 7) return { codigo: 'vencendo', rotulo: 'Vence em ' + dias + ' dia(s)', dias };
  return { codigo: 'ativo', rotulo: 'Ativo', dias };
}
function clientePublico(cliente) {
  const status = statusDoCliente(cliente);
  const usos = Array.isArray(cliente.usos) ? cliente.usos : [];
  return {
    id: cliente.id,
    nome: cliente.nome,
    whatsapp: cliente.whatsapp || '',
    usuario: cliente.usuario,
    plano: cliente.plano || 'Mensal',
    criadoEm: cliente.criadoEm,
    venceEm: cliente.venceEm,
    ativo: !!cliente.ativo,
    status: status.codigo,
    statusRotulo: status.rotulo,
    diasRestantes: typeof status.dias === 'number' ? status.dias : null,
    ultimoUso: usos.length ? usos[usos.length - 1].em : null,
    totalRodadas: usos.length,
    totalEntrou: usos.reduce((s, u) => s + (Number(u.entrou) || 0), 0),
    totalRecusou: usos.reduce((s, u) => s + (Number(u.recusou) || 0), 0),
    usosRecentes: usos.slice(-10).reverse()
  };
}

// ---------------------------------------------------------------- utilidades HTTP
function enviarJSON(res, codigo, obj) {
  const corpo = JSON.stringify(obj);
  res.writeHead(codigo, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Token',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS'
  });
  res.end(corpo);
}
function lerCorpo(req) {
  return new Promise((resolve) => {
    let dados = '';
    req.on('data', (parte) => {
      dados += parte;
      if (dados.length > 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      if (!dados) return resolve({});
      try { resolve(JSON.parse(dados)); } catch (e) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}
function tokenAdmin(req) {
  const h = req.headers['x-admin-token'];
  if (h) return h;
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/admin_token=([a-f0-9]+)/);
  return m ? m[1] : null;
}
function exigirAdmin(req, res) {
  if (!sessaoAdminValida(tokenAdmin(req))) {
    enviarJSON(res, 401, { ok: false, erro: 'Sessão do administrador inválida. Entre de novo.' });
    return false;
  }
  return true;
}

// ---------------------------------------------------------------- rotas da extensão (cliente)
async function rotaLogin(req, res) {
  const corpo = await lerCorpo(req);
  const usuario = String(corpo.usuario || '').trim();
  const senha = String(corpo.senha || '');
  const banco = lerBanco();
  const cliente = banco.clientes.find((c) => c.usuario === usuario);
  if (!cliente || !conferirSenha(senha, cliente.salt, cliente.hash)) {
    return enviarJSON(res, 401, { ok: false, ativo: false, motivo: 'Usuário ou senha incorretos.' });
  }
  const status = statusDoCliente(cliente);
  if (status.codigo === 'desativado') {
    return enviarJSON(res, 403, { ok: false, ativo: false, motivo: 'Licença desativada. Fale com a Gestão Próspero para regularizar.' });
  }
  if (status.codigo === 'vencido') {
    return enviarJSON(res, 403, { ok: false, ativo: false, motivo: 'Mensalidade vencida em ' + formatarData(cliente.venceEm) + '. Renove para voltar a usar.' });
  }
  const token = novoToken();
  sessoesCliente.set(token, { clienteId: cliente.id, expiraEm: Date.now() + DURACAO_CLIENTE_MS });
  enviarJSON(res, 200, {
    ok: true, ativo: true, token,
    nome: cliente.nome, plano: cliente.plano || 'Mensal',
    venceEm: cliente.venceEm, statusRotulo: status.rotulo
  });
}

async function rotaVerificar(req, res) {
  const corpo = await lerCorpo(req);
  const sessao = sessaoClienteValida(corpo.token);
  if (!sessao) {
    return enviarJSON(res, 200, { ativo: false, motivo: 'Sessão expirada. Entre de novo na extensão.' });
  }
  const banco = lerBanco();
  const cliente = banco.clientes.find((c) => c.id === sessao.clienteId);
  if (!cliente) {
    return enviarJSON(res, 200, { ativo: false, motivo: 'Conta não encontrada. Fale com a Gestão Próspero.' });
  }
  const status = statusDoCliente(cliente);
  if (status.codigo === 'desativado') {
    return enviarJSON(res, 200, { ativo: false, motivo: 'Licença desativada. Fale com a Gestão Próspero para regularizar.', venceEm: cliente.venceEm });
  }
  if (status.codigo === 'vencido') {
    return enviarJSON(res, 200, { ativo: false, motivo: 'Mensalidade vencida em ' + formatarData(cliente.venceEm) + '. Renove para voltar a usar.', venceEm: cliente.venceEm });
  }
  enviarJSON(res, 200, { ativo: true, motivo: status.rotulo, venceEm: cliente.venceEm, plano: cliente.plano || 'Mensal', nome: cliente.nome });
}

async function rotaUso(req, res) {
  const corpo = await lerCorpo(req);
  const sessao = sessaoClienteValida(corpo.token);
  if (!sessao) {
    return enviarJSON(res, 401, { ok: false, motivo: 'Sessão expirada. Entre de novo na extensão.' });
  }
  const banco = lerBanco();
  const cliente = banco.clientes.find((c) => c.id === sessao.clienteId);
  if (!cliente) return enviarJSON(res, 404, { ok: false, motivo: 'Conta não encontrada.' });
  if (!Array.isArray(cliente.usos)) cliente.usos = [];
  cliente.usos.push({
    em: new Date().toISOString(),
    loja: String(corpo.loja || 'Loja não informada').slice(0, 120),
    entrou: Number(corpo.entrou) || 0,
    recusou: Number(corpo.recusou) || 0
  });
  salvarBanco(banco);
  enviarJSON(res, 200, { ok: true });
}

function formatarData(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
}

// ---------------------------------------------------------------- rotas do administrador
async function rotaAdminStatus(req, res) {
  const banco = lerBanco();
  enviarJSON(res, 200, { ok: true, temAdmin: !!banco.admin });
}

async function rotaAdminSetup(req, res) {
  const banco = lerBanco();
  if (banco.admin) {
    return enviarJSON(res, 409, { ok: false, erro: 'O administrador já foi criado. Use a tela de login.' });
  }
  const corpo = await lerCorpo(req);
  const usuario = String(corpo.usuario || '').trim();
  const senha = String(corpo.senha || '');
  if (usuario.length < 3) return enviarJSON(res, 400, { ok: false, erro: 'Usuário do administrador precisa de ao menos 3 caracteres.' });
  if (senha.length < 6) return enviarJSON(res, 400, { ok: false, erro: 'Senha do administrador precisa de ao menos 6 caracteres.' });
  const { salt, hash } = gerarHash(senha);
  banco.admin = { usuario, salt, hash, criadoEm: new Date().toISOString() };
  salvarBanco(banco);
  const token = novoToken();
  sessoesAdmin.set(token, { expiraEm: Date.now() + DURACAO_ADMIN_MS });
  enviarJSON(res, 200, { ok: true, token, usuario });
}

async function rotaAdminLogin(req, res) {
  const corpo = await lerCorpo(req);
  const usuario = String(corpo.usuario || '').trim();
  const senha = String(corpo.senha || '');
  const banco = lerBanco();
  if (!banco.admin) {
    return enviarJSON(res, 409, { ok: false, erro: 'Administrador ainda não criado.', temAdmin: false });
  }
  if (usuario !== banco.admin.usuario || !conferirSenha(senha, banco.admin.salt, banco.admin.hash)) {
    return enviarJSON(res, 401, { ok: false, erro: 'Usuário ou senha do administrador incorretos.' });
  }
  const token = novoToken();
  sessoesAdmin.set(token, { expiraEm: Date.now() + DURACAO_ADMIN_MS });
  enviarJSON(res, 200, { ok: true, token, usuario });
}

async function rotaAdminClientesListar(req, res) {
  if (!exigirAdmin(req, res)) return;
  const banco = lerBanco();
  const clientes = banco.clientes.map(clientePublico);
  const resumo = {
    total: clientes.length,
    ativos: clientes.filter((c) => c.status === 'ativo' || c.status === 'vencendo').length,
    vencendo7: clientes.filter((c) => c.status === 'vencendo').length,
    vencidos: clientes.filter((c) => c.status === 'vencido').length,
    desativados: clientes.filter((c) => c.status === 'desativado').length
  };
  enviarJSON(res, 200, { ok: true, clientes, resumo });
}

async function rotaAdminClienteCriar(req, res) {
  if (!exigirAdmin(req, res)) return;
  const corpo = await lerCorpo(req);
  const nome = String(corpo.nome || '').trim();
  const usuario = String(corpo.usuario || '').trim();
  const senha = String(corpo.senha || '');
  const dias = Math.max(1, parseInt(corpo.dias, 10) || 30);
  if (!nome) return enviarJSON(res, 400, { ok: false, erro: 'Informe o nome do cliente.' });
  if (usuario.length < 3) return enviarJSON(res, 400, { ok: false, erro: 'Usuário precisa de ao menos 3 caracteres.' });
  if (senha.length < 4) return enviarJSON(res, 400, { ok: false, erro: 'Senha precisa de ao menos 4 caracteres.' });
  const banco = lerBanco();
  if (banco.clientes.some((c) => c.usuario === usuario)) {
    return enviarJSON(res, 409, { ok: false, erro: 'Já existe um cliente com esse usuário. Escolha outro.' });
  }
  const { salt, hash } = gerarHash(senha);
  const agora = new Date();
  const cliente = {
    id: crypto.randomBytes(8).toString('hex'),
    nome,
    whatsapp: String(corpo.whatsapp || '').trim(),
    usuario,
    salt, hash,
    plano: String(corpo.plano || 'Mensal').trim() || 'Mensal',
    criadoEm: agora.toISOString(),
    venceEm: new Date(agora.getTime() + dias * 24 * 60 * 60 * 1000).toISOString(),
    ativo: true,
    usos: []
  };
  banco.clientes.push(cliente);
  salvarBanco(banco);
  enviarJSON(res, 200, { ok: true, cliente: clientePublico(cliente) });
}

async function rotaAdminClienteEditar(req, res, id) {
  if (!exigirAdmin(req, res)) return;
  const corpo = await lerCorpo(req);
  const banco = lerBanco();
  const cliente = banco.clientes.find((c) => c.id === id);
  if (!cliente) return enviarJSON(res, 404, { ok: false, erro: 'Cliente não encontrado.' });
  if (corpo.nome !== undefined) cliente.nome = String(corpo.nome).trim() || cliente.nome;
  if (corpo.whatsapp !== undefined) cliente.whatsapp = String(corpo.whatsapp).trim();
  if (corpo.plano !== undefined) cliente.plano = String(corpo.plano).trim() || cliente.plano;
  if (corpo.venceEm) {
    const d = new Date(corpo.venceEm);
    if (!isNaN(d.getTime())) cliente.venceEm = d.toISOString();
  }
  if (corpo.usuario !== undefined) {
    const novoUsuario = String(corpo.usuario).trim();
    if (novoUsuario.length >= 3 && novoUsuario !== cliente.usuario) {
      if (banco.clientes.some((c) => c.usuario === novoUsuario)) {
        return enviarJSON(res, 409, { ok: false, erro: 'Já existe um cliente com esse usuário.' });
      }
      cliente.usuario = novoUsuario;
    }
  }
  if (corpo.senha) {
    const { salt, hash } = gerarHash(String(corpo.senha));
    cliente.salt = salt; cliente.hash = hash;
  }
  salvarBanco(banco);
  enviarJSON(res, 200, { ok: true, cliente: clientePublico(cliente) });
}

async function rotaAdminClienteRenovar(req, res, id) {
  if (!exigirAdmin(req, res)) return;
  const corpo = await lerCorpo(req);
  const dias = parseInt(corpo.dias, 10) || 30;
  const banco = lerBanco();
  const cliente = banco.clientes.find((c) => c.id === id);
  if (!cliente) return enviarJSON(res, 404, { ok: false, erro: 'Cliente não encontrado.' });
  // Renovar a partir do maior entre "agora" e o vencimento atual.
  const base = Math.max(Date.now(), new Date(cliente.venceEm).getTime() || 0);
  cliente.venceEm = new Date(base + dias * 24 * 60 * 60 * 1000).toISOString();
  cliente.ativo = true;
  salvarBanco(banco);
  enviarJSON(res, 200, { ok: true, cliente: clientePublico(cliente) });
}

async function rotaAdminClienteAlternar(req, res, id) {
  if (!exigirAdmin(req, res)) return;
  const banco = lerBanco();
  const cliente = banco.clientes.find((c) => c.id === id);
  if (!cliente) return enviarJSON(res, 404, { ok: false, erro: 'Cliente não encontrado.' });
  cliente.ativo = !cliente.ativo;
  salvarBanco(banco);
  enviarJSON(res, 200, { ok: true, cliente: clientePublico(cliente) });
}

async function rotaAdminClienteExcluir(req, res, id) {
  if (!exigirAdmin(req, res)) return;
  const banco = lerBanco();
  const antes = banco.clientes.length;
  banco.clientes = banco.clientes.filter((c) => c.id !== id);
  if (banco.clientes.length === antes) {
    return enviarJSON(res, 404, { ok: false, erro: 'Cliente não encontrado.' });
  }
  salvarBanco(banco);
  enviarJSON(res, 200, { ok: true });
}

// ---------------------------------------------------------------- painel (arquivo painel.txt ao lado, servido em /painel)
let PAINEL_HTML = '';
try {
  PAINEL_HTML = fs.readFileSync(path.join(__dirname, 'painel.txt'), 'utf8');
} catch (e) {
  PAINEL_HTML = '<h1>Painel não encontrado (painel.txt)</h1>';
}

// ---------------------------------------------------------------- servidor
const servidor = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const caminho = url.pathname;
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Token',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS'
      });
      return res.end();
    }
    if (caminho === '/' && req.method === 'GET') {
      res.writeHead(302, { Location: '/painel' });
      return res.end();
    }
    if (caminho === '/painel' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(PAINEL_HTML);
    }
    // Extensão (cliente)
    if (caminho === '/api/login' && req.method === 'POST') return rotaLogin(req, res);
    if (caminho === '/api/verificar' && req.method === 'POST') return rotaVerificar(req, res);
    if (caminho === '/api/uso' && req.method === 'POST') return rotaUso(req, res);
    // Administrador
    if (caminho === '/api/admin/status' && req.method === 'POST') return rotaAdminStatus(req, res);
    if (caminho === '/api/admin/setup' && req.method === 'POST') return rotaAdminSetup(req, res);
    if (caminho === '/api/admin/login' && req.method === 'POST') return rotaAdminLogin(req, res);
    if (caminho === '/api/admin/clientes' && req.method === 'GET') return rotaAdminClientesListar(req, res);
    if (caminho === '/api/admin/clientes' && req.method === 'POST') return rotaAdminClienteCriar(req, res);
    let m = caminho.match(/^\/api\/admin\/clientes\/([a-f0-9]+)\/renovar$/);
    if (m && req.method === 'POST') return rotaAdminClienteRenovar(req, res, m[1]);
    m = caminho.match(/^\/api\/admin\/clientes\/([a-f0-9]+)\/alternar$/);
    if (m && req.method === 'POST') return rotaAdminClienteAlternar(req, res, m[1]);
    m = caminho.match(/^\/api\/admin\/clientes\/([a-f0-9]+)$/);
    if (m && req.method === 'PUT') return rotaAdminClienteEditar(req, res, m[1]);
    if (m && req.method === 'DELETE') return rotaAdminClienteExcluir(req, res, m[1]);

    enviarJSON(res, 404, { ok: false, erro: 'Rota não encontrada.' });
  } catch (erro) {
    console.error('Erro na requisição:', erro);
    enviarJSON(res, 500, { ok: false, erro: 'Erro interno do servidor.' });
  }
});

servidor.listen(PORTA, () => {
  console.log('Servidor de Licenças do AntiFraude 99Food rodando em http://localhost:' + PORTA);
  console.log('Painel do administrador: http://localhost:' + PORTA + '/painel');
});
