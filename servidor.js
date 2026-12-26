'use strict';
/*
 * Servidor de Licenças — Gestão Próspero (multi-produto)
 * Produtos: "antifraude" (AntiFraude 99Food) e "responde-avaliacoes"
 * (Responde Avaliações 99Food). Cada cliente/licença é de UM produto:
 * a licença de um NÃO libera o outro. Clientes antigos sem o campo
 * "produto" são tratados (e migrados na subida) como "antifraude".
 * A extensão AntiFraude NÃO envia "produto" nas chamadas — ausência
 * do campo = "antifraude". A extensão Responde Avaliações envia
 * produto: "responde-avaliacoes" em /api/login e /api/verificar.
 *
 * Node.js usando módulos embutidos (http, crypto, fs, path) e, SOMENTE
 * quando a variável DATABASE_URL existe, o pacote "pg" (Postgres).
 * Rode com:  node servidor.js
 * Porta: variável PORT ou 8080.
 *
 * Armazenamento (dois modos, mesmo documento { admin, clientes, pedidos }):
 *   - COM DATABASE_URL: o banco fica no Postgres (Neon, persistente —
 *     sobrevive a reinício/deploy do Render). O documento inteiro é
 *     guardado numa tabela de UMA linha (estado, id=1, dados jsonb),
 *     criado automaticamente na subida, carregado para a memória e
 *     regravado a cada salvarBanco(). A DATABASE_URL NUNCA vai para log.
 *   - SEM DATABASE_URL: arquivo dados.json ao lado do servidor (modo de
 *     sempre — desenvolvimento local e testes). O pacote "pg" nem é
 *     carregado nesse modo.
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
 *
 * Loja automática (assinatura pelo site):
 *   GET  /assinar                                -> página pública de assinatura (AntiFraude)
 *   GET  /assinar-responde-avaliacoes            -> página pública de assinatura (Responde Avaliações)
 *   POST /api/assinar  {nome, whatsapp, email, senha, plano, produto?}
 *        -> cria cliente INATIVO + pedido e devolve a URL de pagamento (Mercado Pago).
 *           Sem "produto" = antifraude (página antiga); com produto:
 *           "responde-avaliacoes" a cobrança e a licença são do Responde Avaliações.
 *   POST /api/mp/webhook                         -> notificação do Mercado Pago;
 *        pagamento aprovado ATIVA o cliente pelo prazo do plano DO PRODUTO
 *        do pedido (idempotente)
 *   GET  /acesso?pedido=<id>                     -> página do cliente após pagar
 *        (mostra usuário, validade e o download DO PRODUTO — NUNCA a senha)
 * Variáveis de ambiente da loja:
 *   MP_ACCESS_TOKEN  -> Access Token do Mercado Pago do dono (obrigatório p/ cobrar)
 *   BASE_URL         -> endereço público do servidor (ex.: https://antifraude-licencas.onrender.com)
 *   DATABASE_URL     -> (opcional) conexão do Postgres (Neon). Com ela, o
 *                       banco fica no Postgres; sem ela, no arquivo dados.json.
 */

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORTA = process.env.PORT || 8090;
const ARQUIVO_DADOS = path.join(__dirname, 'dados.json');
// Modo de armazenamento: com DATABASE_URL, Postgres (Neon); sem, arquivo.
// A URL em si NUNCA é impressa (nem em log, nem em erro).
const DATABASE_URL = String(process.env.DATABASE_URL || '').trim();
const MODO_POSTGRES = DATABASE_URL.length > 0;

// ---------------------------------------------------------------- loja automática
// Preços e prazos ficam AQUI, no servidor — nunca vêm do navegador.
const PLANOS = {
  mensal: { rotulo: 'Mensal', nome: 'AntiFraude 99Food — Plano Mensal', preco: 49.99, dias: 30 }
};
const LINK_DOWNLOAD = 'https://github.com/bigmegarastreio/antifraude-licencas/raw/main/antifraude-cliente-1.5.4.zip';
const WHATS_SUPORTE = 'https://wa.me/5511965527340';

// ---------------------------------------------------------------- produtos
// Catálogo de produtos vendidos pela Gestão Próspero. O preço do plano
// Mensal de cada produto fica registrado AQUI (definido pelo Leonardo):
//   antifraude          -> Mensal R$ 49,99 / 30 dias (loja automática ativa)
//   responde-avaliacoes -> Mensal R$ 29,99 / 30 dias (loja automática ativa
//                          em /assinar-responde-avaliacoes)
const PRODUTOS = {
  'antifraude': { rotulo: 'AntiFraude 99Food', planoMensal: { rotulo: 'Mensal', preco: 49.99, dias: 30 } },
  'responde-avaliacoes': { rotulo: 'Responde Avaliações 99Food', planoMensal: { rotulo: 'Mensal', preco: 29.99, dias: 30 } }
};
const PRODUTO_PADRAO = 'antifraude';
function produtoValido(p) {
  const chave = String(p || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(PRODUTOS, chave) ? chave : null;
}
function produtoDoCliente(cliente) {
  return produtoValido(cliente && cliente.produto) || PRODUTO_PADRAO;
}
function produtoDaRequisicao(corpo) {
  // Sem "produto" no corpo (extensão AntiFraude) = antifraude.
  return produtoValido(corpo && corpo.produto) || PRODUTO_PADRAO;
}
function rotuloProduto(chave) {
  return (PRODUTOS[chave] || PRODUTOS[PRODUTO_PADRAO]).rotulo;
}

// Download da extensão de cada produto (mostrado na página /acesso).
const LINKS_DOWNLOAD = {
  'antifraude': LINK_DOWNLOAD,
  'responde-avaliacoes': 'https://raw.githubusercontent.com/bigmegarastreio/antifraude-licencas/main/responde-avaliacoes-cliente-1.0.5.zip'
};
// Plano de compra da loja automática de um produto: chave, rótulo, nome da
// cobrança no Mercado Pago, preço e dias — tudo sai do catálogo PRODUTOS
// (o preço NUNCA vem do navegador). Para a AntiFraude o resultado é
// idêntico ao PLANOS.mensal de sempre.
function planoDaCompra(produto) {
  const p = PRODUTOS[produto] || PRODUTOS[PRODUTO_PADRAO];
  return {
    chave: 'mensal',
    rotulo: p.planoMensal.rotulo,
    nome: p.rotulo + ' — Plano ' + p.planoMensal.rotulo,
    preco: p.planoMensal.preco,
    dias: p.planoMensal.dias
  };
}

function mpToken() {
  return String(process.env.MP_ACCESS_TOKEN || '').trim();
}
function basePublica(req) {
  const fixa = String(process.env.BASE_URL || '').trim().replace(/\/+$/, '');
  if (fixa) return fixa;
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host || ('localhost:' + PORTA);
  return proto + '://' + host;
}
function escaparHTML(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}
// Chamada à API do Mercado Pago. O token NUNCA é registrado em log.
function chamarMP(metodo, caminhoMP, corpo) {
  return new Promise((resolve, reject) => {
    const dados = corpo ? JSON.stringify(corpo) : null;
    const cabecalhos = {
      'Authorization': 'Bearer ' + mpToken(),
      'Content-Type': 'application/json'
    };
    if (dados) cabecalhos['Content-Length'] = Buffer.byteLength(dados);
    const reqMP = https.request(
      { hostname: 'api.mercadopago.com', path: caminhoMP, method: metodo, headers: cabecalhos },
      (resp) => {
        let bruto = '';
        resp.on('data', (d) => { bruto += d; });
        resp.on('end', () => {
          let json = null;
          try { json = JSON.parse(bruto); } catch (e) { /* resposta sem JSON */ }
          resolve({ status: resp.statusCode, json });
        });
      }
    );
    reqMP.on('error', reject);
    reqMP.setTimeout(20000, () => reqMP.destroy(new Error('Tempo esgotado ao falar com o Mercado Pago.')));
    if (dados) reqMP.write(dados);
    reqMP.end();
  });
}

// ---------------------------------------------------------------- banco
// O banco é UM documento { admin, clientes, pedidos } nos dois modos:
//  - Postgres (DATABASE_URL presente): o documento fica na tabela
//    "estado" (uma linha só, id=1, coluna dados jsonb). Na subida ele é
//    carregado para a memória (bancoMemoria) e cada salvarBanco()
//    regrava a linha inteira, numa fila para não embaralhar gravações.
//    Gravação no Postgres é assíncrona por natureza; a fila garante a
//    ordem e, como cada gravação leva o documento COMPLETO, uma falha
//    se corrige sozinha na próxima gravação.
//  - Arquivo (sem DATABASE_URL): dados.json ao lado do servidor,
//    leitura/gravação síncronas, exatamente como sempre foi.
let bancoMemoria = null;              // modo Postgres: cópia em memória do banco
let poolPG = null;                    // modo Postgres: pool de conexões
let pgCarregado = false;              // true SÓ depois de ler o banco real do Postgres
let filaGravacaoPG = Promise.resolve(); // gravações no Postgres, em fila

const SQL_CRIAR_TABELA =
  'CREATE TABLE IF NOT EXISTS estado (' +
  'id int PRIMARY KEY, dados jsonb NOT NULL, atualizado_em timestamptz NOT NULL DEFAULT now())';
const SQL_LER_ESTADO = 'SELECT dados FROM estado WHERE id = 1';
const SQL_GRAVAR_ESTADO =
  'INSERT INTO estado (id, dados, atualizado_em) VALUES (1, $1::jsonb, now()) ' +
  'ON CONFLICT (id) DO UPDATE SET dados = EXCLUDED.dados, atualizado_em = now()';

function bancoVazio() {
  return { admin: null, clientes: [], pedidos: [] };
}
function normalizarBanco(dados) {
  if (!dados || typeof dados !== 'object') return bancoVazio();
  if (!Array.isArray(dados.clientes)) dados.clientes = [];
  if (!Array.isArray(dados.pedidos)) dados.pedidos = [];
  // Migração multi-produto: cliente sem produto válido = "antifraude".
  dados.clientes.forEach((c) => { c.produto = produtoDoCliente(c); });
  return dados;
}
function lerBanco() {
  if (MODO_POSTGRES) {
    // No modo Postgres o banco vive em memória (carregado na subida).
    return bancoMemoria || bancoVazio();
  }
  try {
    const bruto = fs.readFileSync(ARQUIVO_DADOS, 'utf8');
    return normalizarBanco(JSON.parse(bruto));
  } catch (e) {
    return bancoVazio();
  }
}
function salvarBanco(dados) {
  if (MODO_POSTGRES) {
    bancoMemoria = dados;
    agendarGravacaoPG();
    return;
  }
  // Escrita segura: grava em arquivo temporário e renomeia por cima.
  const tmp = ARQUIVO_DADOS + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(dados, null, 2), 'utf8');
  fs.renameSync(tmp, ARQUIVO_DADOS);
}
// Enfileira a gravação do documento atual no Postgres. Se o banco real
// NÃO foi carregado na subida (pgCarregado=false), NÃO grava nada —
// para nunca sobrescrever os dados reais com o banco vazio da memória.
function agendarGravacaoPG() {
  if (!pgCarregado || !poolPG || !bancoMemoria) return;
  const copia = JSON.stringify(bancoMemoria);
  filaGravacaoPG = filaGravacaoPG
    .then(() => poolPG.query(SQL_GRAVAR_ESTADO, [copia]))
    .catch((e) => {
      console.error('Postgres: falha ao gravar o banco (nova tentativa na próxima gravação):', e.message);
    });
}
// Sobe a conexão com o Postgres (Neon), cria a tabela se faltar e carrega
// o banco para a memória. Tenta de novo por ~30s (o Neon grátis "dorme"
// e a primeira conexão pode demorar). Retorna true se carregou o banco
// real; false se o servidor deve subir degradado (banco vazio em memória
// e gravações no Postgres DESLIGADAS, para não apagar os dados reais).
async function carregarBancoDoPostgres() {
  let Pool;
  try {
    Pool = require('pg').Pool; // carregado só neste modo
  } catch (e) {
    console.error('Postgres: pacote "pg" não encontrado (rode "npm install"). Servidor sobe SEM gravar no Postgres.');
    bancoMemoria = bancoVazio();
    return false;
  }
  const ehLocal = /localhost|127\.0\.0\.1/.test(DATABASE_URL);
  poolPG = new Pool({
    connectionString: DATABASE_URL,
    ssl: ehLocal ? false : { rejectUnauthorized: false },
    max: 2
  });
  poolPG.on('error', (e) => console.error('Postgres: erro no pool:', e.message));
  const TENTATIVAS = 10;
  for (let tentativa = 1; tentativa <= TENTATIVAS; tentativa++) {
    try {
      await poolPG.query(SQL_CRIAR_TABELA);
      const r = await poolPG.query(SQL_LER_ESTADO);
      let bruto = r.rows && r.rows.length ? r.rows[0].dados : null;
      if (typeof bruto === 'string') { try { bruto = JSON.parse(bruto); } catch (e) { bruto = null; } }
      bancoMemoria = bruto ? normalizarBanco(bruto) : bancoVazio();
      pgCarregado = true;
      console.log('Postgres: banco carregado (' + bancoMemoria.clientes.length + ' cliente(s), ' +
        bancoMemoria.pedidos.length + ' pedido(s)).');
      // Regrava já normalizado (migração multi-produto persistida).
      agendarGravacaoPG();
      return true;
    } catch (e) {
      console.error('Postgres: tentativa ' + tentativa + '/' + TENTATIVAS + ' de conectar/carregar falhou: ' + e.message);
      if (tentativa < TENTATIVAS) await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
  console.error('Postgres: NÃO foi possível carregar o banco. O servidor sobe com banco vazio ' +
    'em memória e NÃO grava no Postgres, para não sobrescrever os dados reais.');
  bancoMemoria = bancoVazio();
  pgCarregado = false;
  return false;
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
const sessoesCliente = new Map(); // token -> {clienteId, produto, expiraEm}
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
  const produto = produtoDoCliente(cliente);
  return {
    id: cliente.id,
    nome: cliente.nome,
    whatsapp: cliente.whatsapp || '',
    usuario: cliente.usuario,
    produto,
    produtoRotulo: rotuloProduto(produto),
    plano: cliente.plano || 'Mensal',
    origem: cliente.origem || 'manual',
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
  const produto = produtoDaRequisicao(corpo);
  const banco = lerBanco();
  // A licença vale só para o produto dela: procura o cliente DENTRO do
  // produto pedido (o mesmo usuário pode existir nos dois produtos).
  const cliente = banco.clientes.find((c) => c.usuario === usuario && produtoDoCliente(c) === produto);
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
  sessoesCliente.set(token, { clienteId: cliente.id, produto, expiraEm: Date.now() + DURACAO_CLIENTE_MS });
  enviarJSON(res, 200, {
    ok: true, ativo: true, token, produto,
    nome: cliente.nome, plano: cliente.plano || 'Mensal',
    venceEm: cliente.venceEm, statusRotulo: status.rotulo
  });
}

async function rotaVerificar(req, res) {
  const corpo = await lerCorpo(req);
  const produto = produtoDaRequisicao(corpo);
  const sessao = sessaoClienteValida(corpo.token);
  if (!sessao) {
    return enviarJSON(res, 200, { ativo: false, motivo: 'Sessão expirada. Entre de novo na extensão.' });
  }
  const banco = lerBanco();
  const cliente = banco.clientes.find((c) => c.id === sessao.clienteId);
  if (!cliente) {
    return enviarJSON(res, 200, { ativo: false, motivo: 'Conta não encontrada. Fale com a Gestão Próspero.' });
  }
  // Trava por produto: a sessão e a licença precisam ser do produto pedido.
  if ((sessao.produto && sessao.produto !== produto) || produtoDoCliente(cliente) !== produto) {
    return enviarJSON(res, 200, {
      ativo: false,
      motivo: 'Esta licença é do produto ' + rotuloProduto(produtoDoCliente(cliente)) +
        ' e não libera o ' + rotuloProduto(produto) + '. Fale com a Gestão Próspero.',
      venceEm: cliente.venceEm
    });
  }
  const status = statusDoCliente(cliente);
  if (status.codigo === 'desativado') {
    return enviarJSON(res, 200, { ativo: false, motivo: 'Licença desativada. Fale com a Gestão Próspero para regularizar.', venceEm: cliente.venceEm });
  }
  if (status.codigo === 'vencido') {
    return enviarJSON(res, 200, { ativo: false, motivo: 'Mensalidade vencida em ' + formatarData(cliente.venceEm) + '. Renove para voltar a usar.', venceEm: cliente.venceEm });
  }
  enviarJSON(res, 200, { ativo: true, motivo: status.rotulo, venceEm: cliente.venceEm, plano: cliente.plano || 'Mensal', nome: cliente.nome, produto: produtoDoCliente(cliente) });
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
    produto: produtoDoCliente(cliente),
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
  const url = new URL(req.url, 'http://localhost');
  const filtroProduto = produtoValido(url.searchParams.get('produto'));
  const todos = banco.clientes.map(clientePublico);
  const clientes = filtroProduto ? todos.filter((c) => c.produto === filtroProduto) : todos;
  const resumo = {
    total: todos.length,
    ativos: todos.filter((c) => c.status === 'ativo' || c.status === 'vencendo').length,
    vencendo7: todos.filter((c) => c.status === 'vencendo').length,
    vencidos: todos.filter((c) => c.status === 'vencido').length,
    desativados: todos.filter((c) => c.status === 'desativado').length,
    porProduto: Object.keys(PRODUTOS).map((chave) => ({
      produto: chave,
      rotulo: PRODUTOS[chave].rotulo,
      total: todos.filter((c) => c.produto === chave).length
    }))
  };
  const produtos = Object.keys(PRODUTOS).map((chave) => ({
    produto: chave,
    rotulo: PRODUTOS[chave].rotulo,
    planoMensal: PRODUTOS[chave].planoMensal
  }));
  enviarJSON(res, 200, { ok: true, clientes, resumo, produtos, filtroProduto: filtroProduto || null });
}

async function rotaAdminClienteCriar(req, res) {
  if (!exigirAdmin(req, res)) return;
  const corpo = await lerCorpo(req);
  const nome = String(corpo.nome || '').trim();
  const usuario = String(corpo.usuario || '').trim();
  const senha = String(corpo.senha || '');
  const produto = produtoValido(corpo.produto) || PRODUTO_PADRAO;
  const dias = Math.max(1, parseInt(corpo.dias, 10) || 30);
  if (!nome) return enviarJSON(res, 400, { ok: false, erro: 'Informe o nome do cliente.' });
  if (usuario.length < 3) return enviarJSON(res, 400, { ok: false, erro: 'Usuário precisa de ao menos 3 caracteres.' });
  if (senha.length < 4) return enviarJSON(res, 400, { ok: false, erro: 'Senha precisa de ao menos 4 caracteres.' });
  const banco = lerBanco();
  // Usuário é único DENTRO do produto (o mesmo usuário pode ter os dois produtos).
  if (banco.clientes.some((c) => c.usuario === usuario && produtoDoCliente(c) === produto)) {
    return enviarJSON(res, 409, { ok: false, erro: 'Já existe um cliente com esse usuário no produto ' + rotuloProduto(produto) + '. Escolha outro.' });
  }
  const { salt, hash } = gerarHash(senha);
  const agora = new Date();
  const cliente = {
    id: crypto.randomBytes(8).toString('hex'),
    nome,
    whatsapp: String(corpo.whatsapp || '').trim(),
    usuario,
    produto,
    salt, hash,
    plano: String(corpo.plano || 'Mensal').trim() || 'Mensal',
    origem: 'manual',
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
  if (corpo.produto !== undefined) {
    const novoProduto = produtoValido(corpo.produto);
    if (!novoProduto) {
      return enviarJSON(res, 400, { ok: false, erro: 'Produto inválido. Use "antifraude" ou "responde-avaliacoes".' });
    }
    if (novoProduto !== produtoDoCliente(cliente) &&
        banco.clientes.some((c) => c.id !== cliente.id && c.usuario === cliente.usuario && produtoDoCliente(c) === novoProduto)) {
      return enviarJSON(res, 409, { ok: false, erro: 'Já existe um cliente com esse usuário no produto ' + rotuloProduto(novoProduto) + '.' });
    }
    cliente.produto = novoProduto;
  }
  if (corpo.venceEm) {
    const d = new Date(corpo.venceEm);
    if (!isNaN(d.getTime())) cliente.venceEm = d.toISOString();
  }
  if (corpo.usuario !== undefined) {
    const novoUsuario = String(corpo.usuario).trim();
    if (novoUsuario.length >= 3 && novoUsuario !== cliente.usuario) {
      if (banco.clientes.some((c) => c.id !== cliente.id && c.usuario === novoUsuario && produtoDoCliente(c) === produtoDoCliente(cliente))) {
        return enviarJSON(res, 409, { ok: false, erro: 'Já existe um cliente com esse usuário neste produto.' });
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

// ---------------------------------------------------------------- loja automática (páginas e rotas)
const CSS_LOJA = `
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, "Segoe UI", Roboto, Arial, sans-serif; background: #f2f4f7; color: #1c2733; }
  header { background: #ea1d2c; color: #fff; padding: 14px 16px; }
  header h1 { margin: 0; font-size: 17px; }
  header p { margin: 2px 0 0; font-size: 12px; opacity: .9; }
  main { max-width: 720px; margin: 0 auto; padding: 14px; }
  .caixa { background: #fff; border-radius: 12px; padding: 16px; box-shadow: 0 1px 4px rgba(0,0,0,.08); margin-bottom: 14px; }
  label { display: block; font-size: 13px; font-weight: 600; margin: 10px 0 4px; }
  input { width: 100%; padding: 11px; border: 1px solid #cfd6dd; border-radius: 8px; font-size: 15px; }
  button, .btn { display: inline-block; border: 0; border-radius: 8px; padding: 12px 16px; font-size: 15px; font-weight: 700; cursor: pointer; text-decoration: none; text-align: center; }
  .btn-principal { background: #ea1d2c; color: #fff; width: 100%; }
  .btn-verde { background: #1d9e4b; color: #fff; width: 100%; }
  .btn-cinza { background: #e7ebef; color: #1c2733; width: 100%; }
  .erro { background: #fdecec; color: #a11; border-radius: 8px; padding: 10px; font-size: 13px; margin-top: 10px; display: none; }
  .aviso { background: #fff7e6; border: 1px solid #f0d9a0; border-radius: 8px; padding: 10px; font-size: 13px; }
  .planos { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin: 8px 0 4px; }
  .plano { border: 2px solid #cfd6dd; border-radius: 12px; padding: 12px; cursor: pointer; text-align: center; }
  .plano.escolhido { border-color: #ea1d2c; background: #fff5f5; }
  .plano b { display: block; font-size: 15px; }
  .plano .preco { display: block; font-size: 24px; font-weight: 800; margin: 4px 0; }
  .plano span { font-size: 12px; color: #5b6b7a; }
  ol.passos { padding-left: 20px; font-size: 14px; line-height: 1.55; }
  @media (max-width: 520px) { .planos { grid-template-columns: 1fr; } }
`;

const ASSINAR_HTML = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Assinar — AntiFraude 99Food</title>
<style>${CSS_LOJA}</style>
</head>
<body>
<header>
  <h1>🛡️ AntiFraude 99Food</h1>
  <p>Gestão Próspero · assinatura automática</p>
</header>
<main>
  <div class="caixa">
    <h2 style="margin-top:0">O que ela faz</h2>
    <p style="font-size:14px;line-height:1.55">A AntiFraude fica na tela de pedidos da sua 99Food no computador, <b>patrulha Cancelamentos e Pós-vendas a cada ~1 minuto</b> e <b>recusa sozinha</b> os pedidos de reembolso/cancelamento pelo fluxo (Avaliar agora → Recusar reembolso → Próxima → motivo de falta de informação → OK), registrando o valor que a loja ia perder no relatório anti-perda.</p>
    <p class="aviso"><b>Aviso honesto:</b> quem decide o cancelamento/reembolso é a 99Food. A AntiFraude faz a recusa do jeito certo e na hora, mas <b>não há garantia</b> de que a 99Food aceite todas.</p>
    <p style="font-size:13px;color:#5b6b7a">Você precisa de um computador com Google Chrome na loja e da tela de pedidos aberta. Não é aplicativo de celular.</p>
  </div>

  <div class="caixa">
    <h2 style="margin-top:0">1 · Plano único</h2>
    <div class="planos">
      <div class="plano escolhido" id="planoMensal" data-plano="mensal"><b>Mensal</b><span class="preco">R$ 49,99</span><span>30 dias de uso</span></div>
    </div>

    <h2>2 · Seus dados</h2>
    <label for="nome">Nome da loja</label>
    <input id="nome" placeholder="Ex.: Açaí da Maria" autocomplete="organization">
    <label for="whats">WhatsApp</label>
    <input id="whats" inputmode="tel" placeholder="11999998888" autocomplete="tel">
    <label for="email">E-mail (será o seu usuário na extensão)</label>
    <input id="email" type="email" placeholder="voce@sualoja.com.br" autocomplete="email">
    <label for="senha">Senha (a que você vai usar na extensão)</label>
    <input id="senha" type="password" autocomplete="new-password">
    <div style="height:12px"></div>
    <button id="btnPagar" class="btn-principal">Ir para o pagamento →</button>
    <div id="erroAssinar" class="erro"></div>
    <p style="font-size:12px;color:#5b6b7a;margin-bottom:0">Pagamento pelo <b>Mercado Pago</b> (Pix ou cartão). Assim que o pagamento aprovar, seu acesso libera sozinho e esta página mostra o download e o passo a passo.</p>
  </div>
</main>
<script>
(function () {
  'use strict';
  var plano = 'mensal';
  function $(id) { return document.getElementById(id); }
  function escolher(p) {
    plano = p;
    $('planoMensal').classList.toggle('escolhido', p === 'mensal');
  }
  $('planoMensal').addEventListener('click', function () { escolher('mensal'); });
  function mostrarErro(msg) { var e = $('erroAssinar'); e.textContent = msg || ''; e.style.display = msg ? 'block' : 'none'; }
  $('btnPagar').addEventListener('click', function () {
    mostrarErro('');
    var corpo = {
      nome: $('nome').value.trim(),
      whatsapp: $('whats').value.trim(),
      email: $('email').value.trim(),
      senha: $('senha').value,
      plano: plano
    };
    if (!corpo.nome) return mostrarErro('Informe o nome da loja.');
    if (!corpo.email) return mostrarErro('Informe o e-mail — ele será o seu usuário.');
    if (!corpo.senha || corpo.senha.length < 4) return mostrarErro('A senha precisa de ao menos 4 caracteres.');
    var btn = $('btnPagar');
    btn.disabled = true; btn.textContent = 'Criando a cobrança…';
    fetch('/api/assinar', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (r) {
        if (r.ok && r.j.urlPagamento) { window.location.href = r.j.urlPagamento; return; }
        throw new Error(r.j.erro || 'Não consegui criar a cobrança. Tente de novo.');
      })
      .catch(function (e) {
        btn.disabled = false; btn.textContent = 'Ir para o pagamento →';
        mostrarErro(e.message);
      });
  });
})();
</script>
</body>
</html>`;

const ASSINAR_RESPONDE_HTML = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Assinar — Responde Avaliações 99Food</title>
<style>${CSS_LOJA}</style>
</head>
<body>
<header>
  <h1>⭐ Responde Avaliações 99Food</h1>
  <p>Gestão Próspero · assinatura automática</p>
</header>
<main>
  <div class="caixa">
    <h2 style="margin-top:0">O que ela faz</h2>
    <p style="font-size:14px;line-height:1.55">O Responde Avaliações fica na página de <b>avaliações dos clientes</b> da sua 99Food no computador e <b>responde sozinho</b> as avaliações que estão aguardando resposta, página por página, até zerar a fila — com textos variados, no nome da sua loja. Você escolhe o modo <b>Automático</b> (ele responde tudo sozinho) ou <b>Revisar</b> (você aprova cada resposta antes de enviar). Ele <b>nunca contesta</b> avaliação.</p>
    <p class="aviso"><b>Aviso honesto:</b> as respostas são <b>públicas</b> e saem no nome da sua loja. Avaliação só pode ser respondida dentro do prazo da 99Food (cerca de 7 dias) — avaliação antiga sem resposta não entra na fila.</p>
    <p style="font-size:13px;color:#5b6b7a">Você precisa de um computador com Google Chrome na loja e da página de avaliações aberta. Não é aplicativo de celular.</p>
  </div>

  <div class="caixa">
    <h2 style="margin-top:0">1 · Plano único</h2>
    <div class="planos">
      <div class="plano escolhido" id="planoMensal" data-plano="mensal"><b>Mensal</b><span class="preco">R$ 29,99</span><span>30 dias de uso</span></div>
    </div>

    <h2>2 · Seus dados</h2>
    <label for="nome">Nome da loja</label>
    <input id="nome" placeholder="Ex.: Açaí da Maria" autocomplete="organization">
    <label for="whats">WhatsApp</label>
    <input id="whats" inputmode="tel" placeholder="11999998888" autocomplete="tel">
    <label for="email">E-mail (será o seu usuário na extensão)</label>
    <input id="email" type="email" placeholder="voce@sualoja.com.br" autocomplete="email">
    <label for="senha">Senha (a que você vai usar na extensão)</label>
    <input id="senha" type="password" autocomplete="new-password">
    <div style="height:12px"></div>
    <button id="btnPagar" class="btn-principal">Ir para o pagamento →</button>
    <div id="erroAssinar" class="erro"></div>
    <p style="font-size:12px;color:#5b6b7a;margin-bottom:0">Pagamento pelo <b>Mercado Pago</b> (Pix ou cartão). Assim que o pagamento aprovar, seu acesso libera sozinho e esta página mostra o download e o passo a passo.</p>
  </div>
</main>
<script>
(function () {
  'use strict';
  var plano = 'mensal';
  function $(id) { return document.getElementById(id); }
  function mostrarErro(msg) { var e = $('erroAssinar'); e.textContent = msg || ''; e.style.display = msg ? 'block' : 'none'; }
  $('btnPagar').addEventListener('click', function () {
    mostrarErro('');
    var corpo = {
      nome: $('nome').value.trim(),
      whatsapp: $('whats').value.trim(),
      email: $('email').value.trim(),
      senha: $('senha').value,
      plano: plano,
      produto: 'responde-avaliacoes'
    };
    if (!corpo.nome) return mostrarErro('Informe o nome da loja.');
    if (!corpo.email) return mostrarErro('Informe o e-mail — ele será o seu usuário.');
    if (!corpo.senha || corpo.senha.length < 4) return mostrarErro('A senha precisa de ao menos 4 caracteres.');
    var btn = $('btnPagar');
    btn.disabled = true; btn.textContent = 'Criando a cobrança…';
    fetch('/api/assinar', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (r) {
        if (r.ok && r.j.urlPagamento) { window.location.href = r.j.urlPagamento; return; }
        throw new Error(r.j.erro || 'Não consegui criar a cobrança. Tente de novo.');
      })
      .catch(function (e) {
        btn.disabled = false; btn.textContent = 'Ir para o pagamento →';
        mostrarErro(e.message);
      });
  });
})();
</script>
</body>
</html>`;

function paginaLoja(titulo, corpoHTML, recarregar, produtoChave) {
  const marca = produtoChave === 'responde-avaliacoes'
    ? '⭐ Responde Avaliações 99Food' : '🛡️ AntiFraude 99Food';
  return '<!DOCTYPE html>\n<html lang="pt-BR">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    (recarregar ? '<meta http-equiv="refresh" content="20">\n' : '') +
    '<title>' + escaparHTML(titulo) + ' — ' + marca + '</title>\n<style>' + CSS_LOJA + '</style>\n</head>\n<body>\n' +
    '<header><h1>' + marca + '</h1><p>Gestão Próspero</p></header>\n<main>\n' + corpoHTML + '\n</main>\n</body>\n</html>';
}

// POST /api/assinar — cria cliente INATIVO + pedido e a cobrança no Mercado Pago.
// O produto vem do corpo: sem "produto" = antifraude (página antiga, fluxo
// idêntico ao de sempre); "responde-avaliacoes" cobra R$ 29,99 e a licença
// criada é desse produto. Preço/dias SEMPRE do catálogo PRODUTOS.
async function rotaAssinar(req, res) {
  const corpo = await lerCorpo(req);
  const nome = String(corpo.nome || '').trim();
  const whatsapp = String(corpo.whatsapp || '').trim();
  const email = String(corpo.email || '').trim().toLowerCase();
  const senha = String(corpo.senha || '');
  const planoChave = String(corpo.plano || '').trim().toLowerCase();
  if (!PLANOS[planoChave]) return enviarJSON(res, 400, { ok: false, erro: 'Escolha o plano Mensal.' });
  const produtoBruto = String(corpo.produto || '').trim().toLowerCase();
  const produto = produtoBruto ? produtoValido(produtoBruto) : PRODUTO_PADRAO;
  if (!produto) return enviarJSON(res, 400, { ok: false, erro: 'Produto inválido.' });
  const plano = planoDaCompra(produto);
  if (nome.length < 2) return enviarJSON(res, 400, { ok: false, erro: 'Informe o nome da loja.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return enviarJSON(res, 400, { ok: false, erro: 'Informe um e-mail válido — ele será o seu usuário na extensão.' });
  }
  if (senha.length < 4) return enviarJSON(res, 400, { ok: false, erro: 'A senha precisa de ao menos 4 caracteres.' });
  if (!mpToken()) {
    return enviarJSON(res, 503, { ok: false, erro: 'Pagamento ainda não configurado. Fale com a Gestão Próspero no WhatsApp para assinar.' });
  }
  const banco = lerBanco();
  if (banco.clientes.some((c) => String(c.usuario).toLowerCase() === email && produtoDoCliente(c) === produto)) {
    return enviarJSON(res, 409, { ok: false, erro: 'Este e-mail já está cadastrado. Se você já é cliente, fale com a Gestão Próspero para renovar.' });
  }
  const agora = new Date();
  const pedido = {
    id: crypto.randomBytes(12).toString('hex'),
    clienteId: null,
    produto,
    plano: planoChave,
    valor: plano.preco,
    dias: plano.dias,
    criadoEm: agora.toISOString(),
    status: 'pendente',
    linkPagamento: '',
    preferenceId: null,
    pagamentoId: null,
    processadoEm: null
  };
  // Cria a cobrança no Mercado Pago (Checkout Pro). Preço vem do plano no servidor.
  const base = basePublica(req);
  let pref;
  try {
    pref = await chamarMP('POST', '/checkout/preferences', {
      items: [{ title: plano.nome, quantity: 1, unit_price: plano.preco, currency_id: 'BRL' }],
      payer: { email },
      external_reference: pedido.id,
      metadata: { produto, pedido_id: pedido.id },
      notification_url: base + '/api/mp/webhook',
      back_urls: {
        success: base + '/acesso?pedido=' + pedido.id,
        pending: base + '/acesso?pedido=' + pedido.id,
        failure: base + '/acesso?pedido=' + pedido.id
      },
      auto_return: 'approved'
    });
  } catch (e) {
    console.error('Erro ao falar com o Mercado Pago:', e.message);
    return enviarJSON(res, 502, { ok: false, erro: 'Não consegui falar com o Mercado Pago agora. Tente de novo em instantes.' });
  }
  const link = pref.json && (pref.json.init_point || pref.json.sandbox_init_point);
  if (!link) {
    const detalhe = pref.json && (pref.json.message || pref.json.error)
      ? String(pref.json.message || pref.json.error) : '';
    console.error('Mercado Pago recusou a cobrança. HTTP ' + pref.status + (detalhe ? ' — ' + detalhe : ''));
    return enviarJSON(res, 502, {
      ok: false,
      erro: 'O Mercado Pago recusou a cobrança' + (detalhe ? ' (' + detalhe + ')' : '') + '. Confira os dados e tente de novo.'
    });
  }
  // Só grava cliente + pedido depois que a cobrança existe (sem registros órfãos).
  const { salt, hash } = gerarHash(senha);
  const cliente = {
    id: crypto.randomBytes(8).toString('hex'),
    nome,
    whatsapp,
    usuario: email,
    produto, // a licença criada é a do produto comprado nesta página
    salt, hash,
    plano: plano.rotulo,
    origem: 'site',
    criadoEm: agora.toISOString(),
    venceEm: agora.toISOString(), // inativo até o pagamento aprovar
    ativo: false,
    usos: []
  };
  pedido.clienteId = cliente.id;
  pedido.linkPagamento = link;
  pedido.preferenceId = pref.json.id || null;
  banco.clientes.push(cliente);
  banco.pedidos.push(pedido);
  salvarBanco(banco);
  enviarJSON(res, 200, { ok: true, pedido: pedido.id, urlPagamento: link });
}

// POST /api/mp/webhook — confirma o pagamento no Mercado Pago e ativa o cliente.
async function rotaWebhookMP(req, res) {
  try {
    const corpo = await lerCorpo(req);
    const consulta = new URL(req.url, 'http://localhost').searchParams;
    let pagamentoId = null;
    if (corpo && corpo.data && corpo.data.id) pagamentoId = String(corpo.data.id);
    else if (corpo && corpo.id && (corpo.type === 'payment' || corpo.topic === 'payment')) pagamentoId = String(corpo.id);
    else if (consulta.get('id') && (consulta.get('topic') === 'payment' || consulta.get('type') === 'payment')) {
      pagamentoId = consulta.get('id');
    }
    if (!pagamentoId || !mpToken()) return enviarJSON(res, 200, { ok: true });
    const pag = await chamarMP('GET', '/v1/payments/' + encodeURIComponent(pagamentoId));
    if (!pag.json || pag.json.status !== 'approved') return enviarJSON(res, 200, { ok: true });
    const referencia = String(pag.json.external_reference || '');
    if (!referencia) return enviarJSON(res, 200, { ok: true });
    const banco = lerBanco();
    const pedido = banco.pedidos.find((p) => p.id === referencia);
    if (!pedido) return enviarJSON(res, 200, { ok: true });
    if (pedido.status === 'pago' && pedido.processadoEm) {
      return enviarJSON(res, 200, { ok: true, repetido: true }); // idempotente
    }
    const cliente = banco.clientes.find((c) => c.id === pedido.clienteId);
    if (!cliente) return enviarJSON(res, 200, { ok: true });
    // O plano (preço/dias) é o do PRODUTO do pedido. Pedidos antigos, sem o
    // campo produto, seguem pelo PLANOS de sempre (AntiFraude).
    const produtoPedido = produtoValido(pedido.produto);
    if (produtoPedido && produtoDoCliente(cliente) !== produtoPedido) {
      console.error('Webhook MP: produto do pedido ' + pedido.id + ' difere do produto do cliente. Pedido não ativado.');
      return enviarJSON(res, 200, { ok: true });
    }
    const plano = produtoPedido ? planoDaCompra(produtoPedido) : (PLANOS[pedido.plano] || PLANOS.mensal);
    const valorPago = Number(pag.json.transaction_amount);
    if (!isNaN(valorPago) && Math.abs(valorPago - plano.preco) > 0.009) {
      console.error('Webhook MP: valor pago difere do plano do pedido ' + pedido.id + '. Pedido não ativado.');
      return enviarJSON(res, 200, { ok: true });
    }
    const baseTempo = Math.max(Date.now(), new Date(cliente.venceEm).getTime() || 0);
    cliente.venceEm = new Date(baseTempo + plano.dias * 24 * 60 * 60 * 1000).toISOString();
    cliente.ativo = true;
    pedido.status = 'pago';
    pedido.pagamentoId = pagamentoId;
    pedido.processadoEm = new Date().toISOString();
    salvarBanco(banco);
    console.log('Pagamento aprovado (pedido ' + pedido.id + '): cliente ' + cliente.usuario + ' ativo até ' + cliente.venceEm + '.');
  } catch (e) {
    console.error('Erro no webhook do Mercado Pago:', e.message);
  }
  enviarJSON(res, 200, { ok: true });
}

// GET /acesso?pedido=<id> — página do cliente depois do pagamento. NUNCA mostra a senha.
function rotaAcesso(req, res, url) {
  const id = String(url.searchParams.get('pedido') || '');
  const banco = lerBanco();
  const pedido = banco.pedidos.find((p) => p.id === id);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  if (!pedido) {
    return res.end(paginaLoja('Pedido não encontrado',
      '<div class="caixa"><h2 style="margin-top:0">Pedido não encontrado</h2>' +
      '<p style="font-size:14px">Confira o link que você recebeu. Se o problema continuar, fale com a Gestão Próspero no WhatsApp.</p>' +
      '<a class="btn btn-cinza" href="' + WHATS_SUPORTE + '">WhatsApp da Gestão Próspero</a></div>'));
  }
  const cliente = banco.clientes.find((c) => c.id === pedido.clienteId);
  // Produto desta compra: o do pedido (compras novas) ou o do cliente.
  const produto = produtoValido(pedido.produto) || (cliente ? produtoDoCliente(cliente) : PRODUTO_PADRAO);
  if (pedido.status === 'pago' && cliente) {
    const cabeca =
      '<div class="caixa"><h2 style="margin-top:0">✅ Acesso liberado!</h2>' +
      '<p style="font-size:14px">Produto: <b>' + escaparHTML(rotuloProduto(produto)) + '</b></p>' +
      '<p style="font-size:14px">Loja: <b>' + escaparHTML(cliente.nome) + '</b></p>' +
      '<p style="font-size:14px">Usuário (e-mail): <b>' + escaparHTML(cliente.usuario) + '</b></p>' +
      '<p style="font-size:14px">Plano: <b>' + escaparHTML(cliente.plano) + '</b> · válido até <b>' + formatarData(cliente.venceEm) + '</b></p>' +
      '<p style="font-size:13px;color:#5b6b7a">Senha: a que você criou no cadastro (por segurança, ela não aparece aqui).</p>';
    let corpo;
    if (produto === 'responde-avaliacoes') {
      corpo = cabeca +
        '<a class="btn btn-verde" href="' + LINKS_DOWNLOAD['responde-avaliacoes'] + '">⬇️ Baixar a extensão (Responde Avaliações 1.0.5)</a>' +
        '<h3>Como instalar e entrar</h3>' +
        '<ol class="passos">' +
        '<li>Baixe o arquivo pelo botão acima e <b>extraia</b> a pasta <b>responde-avaliacoes</b>.</li>' +
        '<li>No Chrome do computador da loja, abra <b>chrome://extensions</b>, ative o <b>Modo do desenvolvedor</b> e clique em <b>Carregar sem compactação</b>, escolhendo a pasta extraída.</li>' +
        '<li>Abra a <b>página de avaliações dos clientes</b> da sua loja na 99Food e deixe ela aberta.</li>' +
        '<li>No painel da extensão, entre com seu <b>e-mail e a senha</b> que você criou.</li>' +
        '<li>Pronto: ele responde as avaliações que estão aguardando resposta, página por página, até zerar a fila.</li>' +
        '</ol>' +
        '<p class="aviso"><b>Aviso honesto:</b> as respostas são públicas e saem no nome da sua loja.</p>' +
        '<p style="font-size:13px">Dúvidas? <a href="' + WHATS_SUPORTE + '">WhatsApp da Gestão Próspero</a></p></div>';
    } else {
      corpo = cabeca +
        '<a class="btn btn-verde" href="' + LINK_DOWNLOAD + '">⬇️ Baixar a extensão (AntiFraude 1.5.4)</a>' +
        '<h3>Como instalar e entrar</h3>' +
        '<ol class="passos">' +
        '<li>Baixe o arquivo pelo botão acima e <b>extraia</b> a pasta <b>gestao-prospero-antifraude</b>.</li>' +
        '<li>No Chrome do computador da loja, abra <b>chrome://extensions</b>, ative o <b>Modo do desenvolvedor</b> e clique em <b>Carregar sem compactação</b>, escolhendo a pasta extraída.</li>' +
        '<li>Abra a <b>tela de pedidos da 99Food</b> e deixe ela aberta.</li>' +
        '<li>No painel da AntiFraude, entre com seu <b>e-mail e a senha</b> que você criou e toque em <b>Entrar e liberar</b>.</li>' +
        '<li>Pronto: a patrulha roda sozinha enquanto a tela de pedidos estiver aberta.</li>' +
        '</ol>' +
        '<p class="aviso"><b>Aviso honesto:</b> quem decide o cancelamento/reembolso é a 99Food — sem garantia de recusa.</p>' +
        '<p style="font-size:13px">Dúvidas? <a href="' + WHATS_SUPORTE + '">WhatsApp da Gestão Próspero</a></p></div>';
    }
    return res.end(paginaLoja('Acesso liberado', corpo, false, produto));
  }
  const botaoPagar = pedido.linkPagamento
    ? '<a class="btn btn-principal" href="' + escaparHTML(pedido.linkPagamento) + '">Ir para o pagamento →</a>'
    : '';
  const rotuloPlanoPendente = produtoValido(pedido.produto)
    ? planoDaCompra(pedido.produto).rotulo : ((PLANOS[pedido.plano] || {}).rotulo || pedido.plano);
  const corpo =
    '<div class="caixa"><h2 style="margin-top:0">⏳ Aguardando pagamento</h2>' +
    '<p style="font-size:14px">Seu pedido do plano <b>' + escaparHTML(rotuloPlanoPendente) +
    '</b> (R$ ' + Number(pedido.valor || 0).toFixed(2).replace('.', ',') + ') ainda não foi confirmado.</p>' +
    '<p style="font-size:14px">Assim que o Mercado Pago aprovar, esta página mostra seu acesso e o download. Ela se atualiza sozinha a cada 20 segundos.</p>' +
    botaoPagar +
    '<p style="font-size:13px;color:#5b6b7a">Já pagou e demorou? Aguarde um instante e atualize a página. Se precisar, fale com a <a href="' + WHATS_SUPORTE + '">Gestão Próspero no WhatsApp</a>.</p></div>';
  return res.end(paginaLoja('Aguardando pagamento', corpo, true, produto));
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
    // Loja automática
    if (caminho === '/assinar' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      // /assinar?produto=responde-avaliacoes mostra a página do outro produto;
      // sem o parâmetro (ou antifraude) é a página da AntiFraude de sempre.
      const produtoPagina = produtoValido(url.searchParams.get('produto'));
      return res.end(produtoPagina === 'responde-avaliacoes' ? ASSINAR_RESPONDE_HTML : ASSINAR_HTML);
    }
    if (caminho === '/assinar-responde-avaliacoes' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(ASSINAR_RESPONDE_HTML);
    }
    if (caminho === '/api/assinar' && req.method === 'POST') return rotaAssinar(req, res);
    if (caminho === '/api/mp/webhook' && req.method === 'POST') return rotaWebhookMP(req, res);
    if (caminho === '/acesso' && req.method === 'GET') return rotaAcesso(req, res, url);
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

// ---------------------------------------------------------------- subida
// Migração multi-produto: clientes antigos sem o campo produto viram
// "antifraude". Hoje a normalização de lerBanco() já faz isso em toda
// leitura; aqui fica a conferência explícita na subida (e a gravação,
// quando o modo permite), nos dois modos de armazenamento.
function migrarProdutosNaSubida() {
  try {
    const banco = lerBanco();
    if (!Array.isArray(banco.clientes)) return;
    let mudou = false;
    banco.clientes.forEach((c) => {
      if (!produtoValido(c.produto)) { c.produto = PRODUTO_PADRAO; mudou = true; }
    });
    if (mudou) {
      salvarBanco(banco);
      console.log('Migração multi-produto: clientes antigos marcados como "' + PRODUTO_PADRAO + '".');
    }
  } catch (e) {
    console.error('Migração multi-produto falhou (segue sem travar):', e.message);
  }
}

async function iniciar() {
  if (MODO_POSTGRES) {
    // O servidor só começa a atender DEPOIS que o banco foi carregado
    // do Postgres (ou das tentativas se esgotarem, no modo degradado).
    await carregarBancoDoPostgres();
  }
  migrarProdutosNaSubida();
  servidor.listen(PORTA, () => {
    console.log('Servidor de Licenças da Gestão Próspero (AntiFraude + Responde Avaliações) rodando em http://localhost:' + PORTA);
    console.log('Painel do administrador: http://localhost:' + PORTA + '/painel');
    console.log('Armazenamento: ' + (MODO_POSTGRES
      ? (pgCarregado ? 'Postgres (persistente)' : 'Postgres INACESSÍVEL — degradado, sem gravar')
      : 'arquivo dados.json (local)'));
  });
}

iniciar();
