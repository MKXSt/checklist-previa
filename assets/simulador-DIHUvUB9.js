import{a as e,i as t,n,o as r,r as i,t as a}from"./index-CslDu4oL.js";var o=`/*
 * Nucleo.gs — regras da ponte do Checklist MakubeX Studios.
 *
 * Este arquivo roda igual em 3 lugares:
 *   1. no Google Apps Script (dentro da planilha), junto com o Codigo.gs;
 *   2. no Node, nos testes e no simulador local;
 *   3. no navegador, na prévia (sem planilha nenhuma).
 *
 * Ele não chama nenhum serviço do Google direto. Tudo passa pelo objeto
 * "banco", que cada lugar implementa do seu jeito:
 *   ler(tabela) -> [linhas]           gravar(tabela, linhas)
 *   obterVersao() -> número          definirVersao(n)
 *   cacheLer(chave) -> texto|null    cacheGravar(chave, texto, segundos)    cacheApagar(chave)
 *   agora() -> milissegundos         aleatorioHex(qtd) -> texto              resumo(texto) -> sha256 em hex
 *   fotoSalvar(equipId, base64, mime) -> fotoId      fotoLer(fotoId) -> {base64, mime}|null      fotoApagar(fotoId)
 */

var NUCLEO_VERSAO = 1;
var TABELAS_SYNC = ['equipamentos', 'malas', 'kits', 'diarias', 'itens', 'config'];
var LIMITE_OPS = 300;
var LIMITE_VALOR = 20000;      // caracteres por valor gravado
var LIMITE_FOTO = 360000;      // caracteres de base64 (uns 270 KB)
var CONVITE_ALFABETO = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
var DIA_MS = 86400000;
var FUSO_MS = -3 * 3600000;    // horário de Brasília
var MAX_FALHAS = 10;           // convites errados antes de bloquear
var BLOQUEIO_S = 600;          // 10 minutos
var CAMPOS_RESERVADOS = { id: 1, versao: 1, fotoId: 1 };
var SEGMENTOS_PROIBIDOS = ['__proto__', 'constructor', 'prototype'];

function nucleoTratar(pedido, banco) {
  try {
    if (!pedido || typeof pedido !== 'object') return nucleoErro('pedido_invalido');
    var acao = String(pedido.acao || '');
    if (acao === 'ping') return { ok: true, app: 'checklist-makubex', nucleo: NUCLEO_VERSAO, agora: banco.agora() };
    if (acao === 'entrar') return nucleoEntrar(pedido, banco);

    var acoes = {
      sincronizar: ['equipe', nucleoSincronizar],
      foto_enviar: ['dono', nucleoFotoEnviar],
      foto_baixar: ['equipe', nucleoFotoBaixar],
      convite_gerar: ['dono', nucleoConviteGerar],
      convite_atual: ['dono', nucleoConviteAtual],
      acessos_listar: ['dono', nucleoAcessosListar],
      acesso_tirar: ['dono', nucleoAcessoTirar],
      sair: ['equipe', nucleoSair]
    };
    if (!Object.prototype.hasOwnProperty.call(acoes, acao)) return nucleoErro('acao_desconhecida');
    var aut = nucleoAutenticar(pedido.token, banco);
    if (!aut.ok) return aut;
    if (acoes[acao][0] === 'dono' && aut.acesso.papel !== 'dono') return nucleoErro('so_dono');
    return acoes[acao][1](pedido, banco, aut.acesso);
  } catch (e) {
    return nucleoErro('falha_interna', String((e && e.message) || e));
  }
}

function nucleoErro(codigo, detalhe) {
  var r = { ok: false, erro: codigo };
  if (detalhe) r.detalhe = detalhe;
  return r;
}

function nucleoTexto(valor, max) {
  if (valor === null || valor === undefined) return '';
  return String(valor).replace(/\\s+/g, ' ').trim().slice(0, max);
}

/* ---------- convites ---------- */

function nucleoNormalizarCodigo(codigo) {
  var c = String(codigo || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (c.length === 11 && c.indexOf('MKX') === 0) c = c.slice(3);
  return c.length === 8 ? c : '';
}

function nucleoFormatarCodigo(c) {
  return 'MKX-' + c.slice(0, 4) + '-' + c.slice(4, 8);
}

function nucleoNovoCodigo(banco) {
  var hex = banco.aleatorioHex(16);
  var c = '';
  for (var i = 0; i < 8; i++) {
    var n = parseInt(hex.substr(i * 2, 2), 16);
    c += CONVITE_ALFABETO.charAt(n % CONVITE_ALFABETO.length);
  }
  return c;
}

function nucleoFimDoDia(agora) {
  var local = agora + FUSO_MS;
  var fim = Math.floor(local / DIA_MS) * DIA_MS + DIA_MS - 1;
  return fim - FUSO_MS;
}

function nucleoConvitePublico(c) {
  return { codigo: nucleoFormatarCodigo(c.codigo), papel: c.papel, validoAte: c.validoAte, usos: c.usos || 0, criadoEm: c.criadoEm };
}

function nucleoCriarConvite(banco, papel, dias, criadoPor) {
  var agora = banco.agora();
  var validoAte;
  if (papel === 'dono') validoAte = agora + DIA_MS;
  else if (dias === 7 || dias === 30) validoAte = agora + dias * DIA_MS;
  else validoAte = nucleoFimDoDia(agora);

  var convites = banco.ler('convites');
  for (var i = 0; i < convites.length; i++) {
    if (convites[i].ativo && convites[i].papel === papel) convites[i].ativo = false;
  }
  var c = {
    id: banco.aleatorioHex(12),
    codigo: nucleoNovoCodigo(banco),
    papel: papel,
    criadoEm: agora,
    validoAte: validoAte,
    usos: 0,
    maxUsos: papel === 'dono' ? 1 : 0,
    ativo: true,
    criadoPor: criadoPor || ''
  };
  convites.push(c);
  banco.gravar('convites', convites);
  return c;
}

/* Usado pela função "configurar" da planilha: gera o 1º convite de dono. */
function nucleoConviteInicial(banco) {
  var c = nucleoCriarConvite(banco, 'dono', 0, 'configurar');
  return nucleoConvitePublico(c);
}

function nucleoConviteGerar(p, banco, acesso) {
  var papel = p.papel === 'dono' ? 'dono' : 'freela';
  var c = nucleoCriarConvite(banco, papel, Number(p.dias), acesso.nome);
  return { ok: true, convite: nucleoConvitePublico(c) };
}

function nucleoConviteAtual(p, banco) {
  var agora = banco.agora();
  var lista = banco.ler('convites').filter(function (c) {
    return c.ativo && c.validoAte > agora && (!c.maxUsos || c.usos < c.maxUsos);
  });
  return { ok: true, convites: lista.map(nucleoConvitePublico) };
}

/* ---------- acesso ---------- */

function nucleoEntrar(p, banco) {
  var falhas = Number(banco.cacheLer('falhas') || 0);
  if (falhas >= MAX_FALHAS) return nucleoErro('bloqueado');
  var nome = nucleoTexto(p.nome, 40);
  if (!nome) return nucleoErro('nome_obrigatorio');
  var codigo = nucleoNormalizarCodigo(p.codigo);
  var agora = banco.agora();
  var convites = banco.ler('convites');
  var c = null;
  if (codigo) {
    for (var i = 0; i < convites.length; i++) {
      var x = convites[i];
      if (x.ativo && x.codigo === codigo && x.validoAte > agora && (!x.maxUsos || (x.usos || 0) < x.maxUsos)) { c = x; break; }
    }
  }
  if (!c) {
    banco.cacheGravar('falhas', String(falhas + 1), BLOQUEIO_S);
    return nucleoErro('convite_invalido');
  }
  var token = banco.aleatorioHex(48);
  var acesso = {
    id: banco.aleatorioHex(12),
    nome: nome,
    papel: c.papel,
    tokenHash: banco.resumo(token),
    conviteId: c.id,
    criadoEm: agora,
    validoAte: c.papel === 'freela' ? c.validoAte : null,
    ultimoUso: agora,
    ativo: true
  };
  var acessos = banco.ler('acessos');
  acessos.push(acesso);
  banco.gravar('acessos', acessos);
  c.usos = (c.usos || 0) + 1;
  if (c.maxUsos && c.usos >= c.maxUsos) c.ativo = false;
  banco.gravar('convites', convites);
  return { ok: true, token: token, papel: acesso.papel, nome: nome, acessoId: acesso.id, validoAte: acesso.validoAte };
}

function nucleoAutenticar(token, banco) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) return nucleoErro('sem_acesso');
  var h = banco.resumo(token);
  var guardado = banco.cacheLer('acc:' + h);
  var acesso = guardado ? JSON.parse(guardado) : null;
  if (!acesso) {
    var lista = banco.ler('acessos');
    for (var i = 0; i < lista.length; i++) {
      if (lista[i].tokenHash === h) { acesso = lista[i]; break; }
    }
    if (acesso) banco.cacheGravar('acc:' + h, JSON.stringify(acesso), 600);
  }
  if (!acesso || !acesso.ativo) return nucleoErro('sem_acesso');
  if (acesso.validoAte && banco.agora() > acesso.validoAte) return nucleoErro('acesso_vencido');
  return { ok: true, acesso: acesso };
}

function nucleoAcessosListar(p, banco, acesso) {
  var agora = banco.agora();
  var lista = banco.ler('acessos').filter(function (a) {
    return a.ativo && (!a.validoAte || a.validoAte > agora);
  }).map(function (a) {
    return { id: a.id, nome: a.nome, papel: a.papel, criadoEm: a.criadoEm, validoAte: a.validoAte, ultimoUso: a.ultimoUso, eu: a.id === acesso.id };
  });
  return { ok: true, acessos: lista };
}

function nucleoTirarAcessos(banco, filtro) {
  var lista = banco.ler('acessos');
  var n = 0;
  for (var i = 0; i < lista.length; i++) {
    var a = lista[i];
    if (a.ativo && filtro(a)) {
      a.ativo = false;
      banco.cacheApagar('acc:' + a.tokenHash);
      n++;
    }
  }
  if (n) banco.gravar('acessos', lista);
  return n;
}

function nucleoAcessoTirar(p, banco, acesso) {
  var todos = p.todosFreelas === true;
  var alvo = String(p.acessoId || '');
  if (!todos && !alvo) return nucleoErro('pedido_invalido');
  var n = nucleoTirarAcessos(banco, function (a) {
    if (a.id === acesso.id) return false;
    return (todos && a.papel === 'freela') || (alvo && a.id === alvo);
  });
  return { ok: true, tirados: n };
}

function nucleoSair(p, banco, acesso) {
  nucleoTirarAcessos(banco, function (a) { return a.id === acesso.id; });
  return { ok: true };
}

/* ---------- sincronização ---------- */

function nucleoPermitidoFreela(t, chave) {
  if (t === 'itens') {
    return /^conf\\.[a-z0-9_]{1,20}$/.test(chave) || chave === 'ocorrencia' || /^pos\\.(carregado|descarregado|backup)$/.test(chave);
  }
  if (t === 'diarias') {
    return /^varreduras\\.[a-z0-9_]{1,20}\\.(lugares\\.[A-Za-z0-9_-]{1,40}|concluida)$/.test(chave) || /^encerradas\\.[a-z0-9_]{1,20}$/.test(chave);
  }
  return false;
}

function nucleoValidarOp(op, dono) {
  if (!op || typeof op !== 'object') return 'op_invalida';
  if (TABELAS_SYNC.indexOf(op.t) < 0) return 'tabela_invalida';
  if (typeof op.id !== 'string' || !/^[A-Za-z0-9_-]{3,40}$/.test(op.id)) return 'id_invalido';
  if (!op.c || typeof op.c !== 'object' || Array.isArray(op.c)) return 'campos_invalidos';
  var chaves = Object.keys(op.c);
  if (!chaves.length || chaves.length > 40) return 'campos_invalidos';
  for (var i = 0; i < chaves.length; i++) {
    var chave = chaves[i];
    if (!/^[A-Za-z0-9_-]{1,40}(\\.[A-Za-z0-9_-]{1,40}){0,3}$/.test(chave)) return 'campo_invalido';
    var partes = chave.split('.');
    for (var j = 0; j < partes.length; j++) {
      if (SEGMENTOS_PROIBIDOS.indexOf(partes[j]) >= 0) return 'campo_invalido';
    }
    if (Object.prototype.hasOwnProperty.call(CAMPOS_RESERVADOS, partes[0])) return 'campo_reservado';
    var valor = op.c[chave];
    var texto = JSON.stringify(valor === undefined ? null : valor);
    if (texto.length > LIMITE_VALOR) return 'valor_grande';
    if (partes[0] === 'apagado' && typeof valor !== 'boolean') return 'valor_invalido';
    if (!dono && !nucleoPermitidoFreela(op.t, chave)) return 'sem_permissao';
  }
  return '';
}

function nucleoAplicarCaminho(obj, caminho, valor) {
  var partes = caminho.split('.');
  var alvo = obj;
  for (var i = 0; i < partes.length - 1; i++) {
    var p = partes[i];
    if (!Object.prototype.hasOwnProperty.call(alvo, p) || !alvo[p] || typeof alvo[p] !== 'object' || Array.isArray(alvo[p])) alvo[p] = {};
    alvo = alvo[p];
  }
  alvo[partes[partes.length - 1]] = (valor === undefined) ? null : valor;
}

function nucleoSincronizar(p, banco, acesso) {
  var desde = Number(p.desde) || 0;
  var ops = Array.isArray(p.ops) ? p.ops : [];
  if (ops.length > LIMITE_OPS) return nucleoErro('ops_demais');
  var versaoAtual = banco.obterVersao();

  // nada novo dos dois lados: responde sem abrir as abas
  if (!ops.length && desde > 0 && desde === versaoAtual) {
    return { ok: true, versao: versaoAtual, completo: false, mudancas: {}, rejeitadas: [] };
  }

  var tabelas = {};
  function tab(t) {
    if (!tabelas[t]) {
      var linhas = banco.ler(t);
      var indice = {};
      for (var i = 0; i < linhas.length; i++) indice[linhas[i].id] = i;
      tabelas[t] = { linhas: linhas, indice: indice, mudou: false };
    }
    return tabelas[t];
  }

  var dono = acesso.papel === 'dono';
  var rejeitadas = [];
  var tocadas = [];
  for (var i = 0; i < ops.length; i++) {
    var op = ops[i];
    var motivo = nucleoValidarOp(op, dono);
    if (motivo) { rejeitadas.push({ i: i, motivo: motivo }); continue; }
    var tb = tab(op.t);
    var pos = tb.indice[op.id];
    var linha = pos === undefined ? null : tb.linhas[pos];
    if (!linha) {
      if (!dono) { rejeitadas.push({ i: i, motivo: 'nao_existe' }); continue; }
      linha = { id: op.id, versao: 0, apagado: false };
      tb.linhas.push(linha);
      tb.indice[op.id] = tb.linhas.length - 1;
    } else if (linha.apagado && !dono) {
      rejeitadas.push({ i: i, motivo: 'apagado' });
      continue;
    }
    var chaves = Object.keys(op.c);
    for (var k = 0; k < chaves.length; k++) nucleoAplicarCaminho(linha, chaves[k], op.c[chaves[k]]);
    tb.mudou = true;
    tocadas.push(linha);
  }

  var versao = versaoAtual;
  if (tocadas.length) {
    versao = versaoAtual + 1;
    for (var x = 0; x < tocadas.length; x++) tocadas[x].versao = versao;
    for (var nome in tabelas) {
      if (Object.prototype.hasOwnProperty.call(tabelas, nome) && tabelas[nome].mudou) banco.gravar(nome, tabelas[nome].linhas);
    }
    banco.definirVersao(versao);
  }

  var completo = desde <= 0 || desde > versaoAtual;
  var mudancas = {};
  if (completo || desde < versao) {
    for (var t = 0; t < TABELAS_SYNC.length; t++) {
      var nomeT = TABELAS_SYNC[t];
      var lista = tab(nomeT).linhas.filter(function (l) {
        return completo ? !l.apagado : (Number(l.versao) || 0) > desde;
      });
      if (lista.length) mudancas[nomeT] = lista;
    }
  }

  nucleoMarcarUso(banco, acesso);
  return { ok: true, versao: versao, completo: completo, mudancas: mudancas, rejeitadas: rejeitadas };
}

function nucleoMarcarUso(banco, acesso) {
  var agora = banco.agora();
  if (acesso.ultimoUso && agora - acesso.ultimoUso < 6 * 3600000) return;
  var lista = banco.ler('acessos');
  for (var i = 0; i < lista.length; i++) {
    if (lista[i].id === acesso.id) {
      lista[i].ultimoUso = agora;
      banco.gravar('acessos', lista);
      banco.cacheApagar('acc:' + lista[i].tokenHash);
      return;
    }
  }
}

/* ---------- fotos ---------- */

function nucleoFotoEnviar(p, banco) {
  var equipId = String(p.equipId || '');
  if (!/^[A-Za-z0-9_-]{3,40}$/.test(equipId)) return nucleoErro('id_invalido');
  var b64 = String(p.base64 || '');
  if (!b64 || b64.length > LIMITE_FOTO || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return nucleoErro('foto_invalida');
  var mime = (p.mime === 'image/png' || p.mime === 'image/webp') ? p.mime : 'image/jpeg';
  var equips = banco.ler('equipamentos');
  var eq = null;
  for (var i = 0; i < equips.length; i++) if (equips[i].id === equipId) { eq = equips[i]; break; }
  if (!eq || eq.apagado) return nucleoErro('nao_existe');
  var antigo = eq.fotoId;
  var fotoId = banco.fotoSalvar(equipId, b64, mime);
  if (antigo) banco.fotoApagar(antigo);
  var versao = banco.obterVersao() + 1;
  eq.fotoId = fotoId;
  eq.versao = versao;
  banco.gravar('equipamentos', equips);
  banco.definirVersao(versao);
  return { ok: true, fotoId: fotoId, versao: versao };
}

function nucleoFotoBaixar(p, banco) {
  var fotoId = String(p.fotoId || '');
  if (!/^[A-Za-z0-9_-]{6,60}$/.test(fotoId)) return nucleoErro('id_invalido');
  var usada = banco.ler('equipamentos').some(function (e) { return e.fotoId === fotoId; });
  if (!usada) return nucleoErro('nao_existe');
  var f = banco.fotoLer(fotoId);
  if (!f) return nucleoErro('nao_existe');
  return { ok: true, fotoId: fotoId, base64: f.base64, mime: f.mime };
}
`;function s({estado:e,agora:t,aleatorioHex:n,resumo:r}){let i=e||{tabelas:{},versao:0,fotos:{}};i.tabelas||(i.tabelas={}),i.fotos||(i.fotos={});let a=new Map,o=t||(()=>Date.now()),s=e=>JSON.parse(JSON.stringify(e));return{estado:i,ler:e=>s(i.tabelas[e]||[]),gravar:(e,t)=>{i.tabelas[e]=s(t)},obterVersao:()=>i.versao||0,definirVersao:e=>{i.versao=e},cacheLer:e=>{let t=a.get(e);return t?t.ate<=o()?(a.delete(e),null):t.v:null},cacheGravar:(e,t,n)=>{a.set(e,{v:String(t),ate:o()+n*1e3})},cacheApagar:e=>{a.delete(e)},agora:o,aleatorioHex:n,resumo:r,fotoSalvar:(e,t,r)=>{let a=n(16);return i.fotos[a]={equipId:e,base64:t,mime:r},a},fotoLer:e=>i.fotos[e]?{base64:i.fotos[e].base64,mime:i.fotos[e].mime}:null,fotoApagar:e=>{delete i.fotos[e]}}}function c(e){let t=[0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,961987163,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,310598401,607225278,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0xfc19dc6,604807628,770255983,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x6ca6351,338241895,666307205,773529912,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,275423344,430227734,506948616,659060556,883997877,958139571,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2],n=new TextEncoder().encode(String(e)),r=n.length*8,i=n.length+9+63>>6<<6,a=new Uint8Array(i);a.set(n),a[n.length]=128;let o=new DataView(a.buffer);o.setUint32(i-4,r>>>0),o.setUint32(i-8,Math.floor(r/4294967296));let s=[0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,528734635,0x5be0cd19],c=new Uint32Array(64),l=(e,t)=>e>>>t|e<<32-t;for(let e=0;e<i;e+=64){for(let t=0;t<16;t++)c[t]=o.getUint32(e+t*4);for(let e=16;e<64;e++){let t=l(c[e-15],7)^l(c[e-15],18)^c[e-15]>>>3,n=l(c[e-2],17)^l(c[e-2],19)^c[e-2]>>>10;c[e]=c[e-16]+t+c[e-7]+n>>>0}let[n,r,i,a,u,d,f,p]=s;for(let e=0;e<64;e++){let o=l(u,6)^l(u,11)^l(u,25),s=u&d^~u&f,m=p+o+s+t[e]+c[e]>>>0,h=(l(n,2)^l(n,13)^l(n,22))+(n&r^n&i^r&i)>>>0;p=f,f=d,d=u,u=a+m>>>0,a=i,i=r,r=n,n=m+h>>>0}s[0]=s[0]+n>>>0,s[1]=s[1]+r>>>0,s[2]=s[2]+i>>>0,s[3]=s[3]+a>>>0,s[4]=s[4]+u>>>0,s[5]=s[5]+d>>>0,s[6]=s[6]+f>>>0,s[7]=s[7]+p>>>0}return s.map(e=>e.toString(16).padStart(8,`0`)).join(``)}var l=(e,t,n,r,i=1,a=`normal`)=>({id:e,nome:t,categoria:n,malaId:r,qtd:i,tipo:a,exemplo:!0});function u(e=Date.now()){let r=n(e),o=6e4,s=[{id:`ma_camera`,nome:`Mala de câmera`,descricao:`Mochila preta`,exemplo:!0},{id:`ma_luz`,nome:`Bolsa de luz`,descricao:`Bolsa grande de lona`,exemplo:!0},{id:`ma_audio`,nome:`Case de áudio`,descricao:`Case pequeno rígido`,exemplo:!0},{id:`ma_producao`,nome:`Sacola de produção`,descricao:`Objetos de cena e food styling`,exemplo:!0}],c=[l(`eq_cam1`,`Câmera principal`,`cameras`,`ma_camera`),l(`eq_cam2`,`Câmera reserva`,`cameras`,`ma_camera`),l(`eq_l2470`,`Lente 24-70mm`,`lentes`,`ma_camera`),l(`eq_l50`,`Lente 50mm`,`lentes`,`ma_camera`),l(`eq_lmacro`,`Lente macro 100mm`,`lentes`,`ma_camera`),l(`eq_tampa`,`Tampa de lente`,`acessorios`,`ma_camera`,3),l(`eq_bat`,`Bateria`,`energia`,`ma_camera`,6,`bateria`),l(`eq_carreg`,`Carregador de bateria`,`energia`,`ma_camera`,2),l(`eq_sd1`,`Cartão SD 1`,`cartoes`,`ma_camera`,1,`cartao`),l(`eq_sd2`,`Cartão SD 2`,`cartoes`,`ma_camera`,1,`cartao`),l(`eq_sd3`,`Cartão SD 3`,`cartoes`,`ma_camera`,1,`cartao`),l(`eq_sd4`,`Cartão SD 4`,`cartoes`,`ma_camera`,1,`cartao`),l(`eq_tripe`,`Tripé de câmera`,`suportes`,``),l(`eq_tripeluz`,`Tripé de luz`,`suportes`,``,2),l(`eq_led`,`Luz LED de painel`,`luz`,`ma_luz`,2),l(`eq_softbox`,`Softbox`,`luz`,`ma_luz`),l(`eq_rebatedor`,`Rebatedor 5 em 1`,`luz`,`ma_luz`),l(`eq_ext`,`Extensão elétrica`,`energia`,`ma_luz`,2),l(`eq_lapela`,`Microfone de lapela`,`audio`,`ma_audio`),l(`eq_gravador`,`Gravador de áudio`,`audio`,`ma_audio`),l(`eq_fundo`,`Fundo de madeira`,`producao`,`ma_producao`),l(`eq_borrifador`,`Borrifador`,`producao`,`ma_producao`),l(`eq_pincas`,`Pinças de food styling`,`producao`,`ma_producao`),l(`eq_gaffer`,`Fita gaffer`,`acessorios`,`ma_producao`)];c.find(e=>e.id===`eq_rebatedor`).emprestimo={para:`Estúdio vizinho (exemplo)`,ate:t(r,-1),desde:t(r,-5)};let u=(e,t=1)=>({equipId:e,qtd:t}),d=[{id:`kit_foto`,nome:`Gastronomia – foto`,exemplo:!0,itens:[u(`eq_cam1`),u(`eq_l2470`),u(`eq_l50`),u(`eq_lmacro`),u(`eq_tampa`,3),u(`eq_bat`,4),u(`eq_carreg`),u(`eq_sd1`),u(`eq_sd2`),u(`eq_tripe`),u(`eq_tripeluz`,2),u(`eq_led`,2),u(`eq_softbox`),u(`eq_ext`,2),u(`eq_fundo`),u(`eq_borrifador`),u(`eq_pincas`),u(`eq_gaffer`)]},{id:`kit_video`,nome:`Gastronomia – vídeo`,exemplo:!0,itens:[u(`eq_cam1`),u(`eq_cam2`),u(`eq_l2470`),u(`eq_bat`,6),u(`eq_carreg`,2),u(`eq_sd1`),u(`eq_sd2`),u(`eq_sd3`),u(`eq_sd4`),u(`eq_tripe`),u(`eq_tripeluz`,2),u(`eq_led`,2),u(`eq_lapela`),u(`eq_gravador`),u(`eq_ext`,2),u(`eq_gaffer`)]}],f=new Map(c.map(e=>[e.id,e])),p=[],m=(e,t,n=[])=>{let r=i(d.filter(e=>t.includes(e.id)),f);for(let[t,n]of r){let r=f.get(t);p.push({id:`${e}_${t}`,diariaId:e,equipId:t,nome:r.nome,categoria:r.categoria,malaId:r.malaId,tipo:r.tipo,qtd:n,conf:{},exemplo:!0})}for(let t of n)p.push({...t,diariaId:e,conf:{},exemplo:!0})},h=(e,t,n,r,i=()=>!0,a=e=>e.qtd)=>{for(let o of p)o.diariaId===e&&i(o)&&(o.conf[t]={qtd:a(o),por:n,em:r})},g=`di_hoje`;m(g,[`kit_foto`],[{id:`di_hoje_hmi`,equipId:null,nome:`Luz HMI alugada`,categoria:`luz`,malaId:``,tipo:`normal`,qtd:1,deFora:{de:`Locadora Exemplo`,devolverAte:t(r,2),devolvido:null}}]),h(g,`saida`,`Gabriel`,e-150*o);let _=0;h(g,`set_1`,`Gabriel`,e-6*o,e=>![`eq_tampa`,`eq_ext`,`eq_pincas`,`eq_tripeluz`].includes(e.equipId)&&_++<12),h(g,`set_1`,`Gabriel`,e-4*o,e=>e.equipId===`eq_tampa`,()=>2);let v=`di_amanha`;m(v,[`kit_video`]);let y=`di_passada`;m(y,[`kit_foto`]),h(y,`saida`,`Jorge`,e-4320*o),h(y,`set_1`,`Jorge`,e-4320*o+300*o,e=>e.equipId!==`eq_tripeluz`),h(y,`volta`,`Jorge`,e-4320*o+360*o,e=>e.equipId!==`eq_tripeluz`);let b=p.find(e=>e.id===`di_passada_eq_tripeluz`);b.conf.set_1={qtd:1,por:`Jorge`,em:e-4320*o+300*o},b.ocorrencia={tipo:`ficou_local`,texto:`1 dos 2 tripés ficou atrás do balcão`,etapa:`set_1`,por:`Jorge`,em:e-4320*o+305*o,resolvida:null};for(let t of p)t.diariaId===y&&t.tipo===`bateria`&&(t.pos={carregado:{por:`Jorge`,em:e-2880*o}});p.find(e=>e.id===`di_passada_eq_sd1`).pos={descarregado:{por:`Jorge`,em:e-2880*o}};let x=`di_antiga`;m(x,[`kit_foto`]);for(let t of[`saida`,`set_1`,`volta`])h(x,t,`Gabriel`,e-14400*o);for(let e of p)e.diariaId===x&&(e.tipo===`cartao`||e.tipo===`bateria`)&&(e.pos={carregado:{por:`Gabriel`,em:1},descarregado:{por:`Gabriel`,em:1},backup:{por:`Gabriel`,em:1}});let S=(t,n=0)=>e+t*1440*o+n*o;return{equipamentos:c,malas:s,kits:d,diarias:[{id:g,cliente:`Restaurante Exemplo`,data:r,hora:`14:00`,locais:[{id:`l1`,nome:`Rua Exemplo, 123 – Centro`}],kits:[`kit_foto`],status:`aberta`,encerradas:{saida:{por:`Gabriel`,em:e-140*o}},varreduras:{},criadaPor:`Jorge`,criadaEm:S(-1),exemplo:!0},{id:v,cliente:`Café Exemplo`,data:t(r,1),hora:`09:00`,locais:[{id:`l1`,nome:`Av. Exemplo, 500`}],kits:[`kit_video`],status:`aberta`,encerradas:{},varreduras:{},criadaPor:`Jorge`,criadaEm:S(-1),exemplo:!0},{id:y,cliente:`Bistrô Exemplo`,data:t(r,-3),hora:`10:00`,locais:[{id:`l1`,nome:`Rua das Flores, 45 (exemplo)`}],kits:[`kit_foto`],status:`aberta`,encerradas:{saida:{por:`Jorge`,em:S(-3)},set_1:{por:`Jorge`,em:S(-3,310)},volta:{por:`Jorge`,em:S(-3,365)}},varreduras:{set_1:{lugares:Object.fromEntries(a.map(e=>[e.id,{por:`Jorge`,em:S(-3,308)}])),concluida:{por:`Jorge`,em:S(-3,309)}}},criadaPor:`Jorge`,criadaEm:S(-4),exemplo:!0},{id:x,cliente:`Padaria Exemplo`,data:t(r,-10),hora:`08:00`,locais:[{id:`l1`,nome:`Praça Exemplo, 10`}],kits:[`kit_foto`],status:`concluida`,concluida:{por:`Gabriel`,em:S(-9)},encerradas:{saida:{por:`Gabriel`,em:S(-10)},set_1:{por:`Gabriel`,em:S(-10,200)},volta:{por:`Gabriel`,em:S(-10,260)},pos:{por:`Gabriel`,em:S(-9)}},varreduras:{},criadaPor:`Gabriel`,criadaEm:S(-11),exemplo:!0}],itens:p,config:[{id:`varredura`,lugares:a}]}}var d=`checklist-previa-servidor`,f=null,p=null,m=null,h=null,g=null;function _(e){let t=new Uint8Array(Math.ceil(e/2));return crypto.getRandomValues(t),Array.from(t,e=>e.toString(16).padStart(2,`0`)).join(``).slice(0,e)}async function v(){m=function(e){return Function(e+`
;return { nucleoTratar: nucleoTratar, nucleoConviteInicial: nucleoConviteInicial, nucleoCriarConvite: nucleoCriarConvite, nucleoFormatarCodigo: nucleoFormatarCodigo };`)()}(o),h=await r(d,1,{upgrade:e=>e.createObjectStore(`estado`)});let e=await h.get(`estado`,`tudo`)||null;if(p=s({estado:e,aleatorioHex:_,resumo:c}),!e){let e=u();for(let t of Object.keys(e))p.gravar(t,e[t].map(e=>({...e,versao:1,apagado:!1})));p.definirVersao(1);let t=Date.now()+31536e6,n=m.nucleoCriarConvite(p,`dono`,0,`prévia`),r=m.nucleoCriarConvite(p,`freela`,30,`prévia`),i=p.ler(`convites`).map(e=>({...e,validoAte:t,maxUsos:0}));p.gravar(`convites`,i),p.estado.previa={dono:m.nucleoFormatarCodigo(n.codigo),freela:m.nucleoFormatarCodigo(r.codigo)},await h.put(`estado`,p.estado,`tudo`)}}function y(){clearTimeout(g),g=setTimeout(()=>{h.put(`estado`,p.estado,`tudo`).catch(()=>{})},400)}var b=e=>new Promise(t=>setTimeout(t,e));async function x(e){if(f||(f=v()),await f,typeof navigator<`u`&&navigator.onLine===!1)throw Error(`sem_internet`);await b(200+Math.random()*300);let t=m.nucleoTratar(JSON.parse(JSON.stringify(e)),p);return y(),JSON.parse(JSON.stringify(t))}async function S(){f||(f=v()),await f;let e=Date.now()+31536e6,t=[p.estado.previa.dono,p.estado.previa.freela].map(e=>e.replace(/^MKX-/,``).replace(/-/g,``));return p.gravar(`convites`,p.ler(`convites`).map(n=>t.includes(n.codigo)?{...n,ativo:!0,validoAte:e,maxUsos:0}:n)),y(),p.estado.previa}async function C(){h&&h.close(),await e(d),await e(`checklist-previa`)}export{S as codigosPrevia,C as recomecarPrevia,x as tratar};