import http from 'http';
import fs from 'fs';
import path from 'path';
import { URL } from 'url';

const PORT = process.env.PORT || 8080;
const FILE_PATH = path.join(process.cwd(), 'app_portable.html');
const DB_PATH = path.join(process.cwd(), 'db.json');
const MILL_CATALOG_PATH = path.join(process.cwd(), 'rollos_molino.json');

const MILL_PARAM_KEYS = [
  'remision', 'tipo_papel', 'categoria_papel', 'peso_base', 'porcentaje_humedad',
  'mullen', 'tension_dm', 'tension_cm', 'rasgado_dm', 'rasgado_cm', 'cobb',
  'calibre', 'poro', 'cfc', 'rct', 'gota', 'cmt', 'origen_molino'
];

function normRolloKey(val) {
  return String(val || '').trim().toUpperCase().replace(/^(DR|R-|B-|L-)/, '').replace(/^0+/, '');
}

let MILL_CATALOG_LIST = [];
const MILL_CATALOG_BY_KEY = new Map();
try {
  if (fs.existsSync(MILL_CATALOG_PATH)) {
    const raw = fs.readFileSync(MILL_CATALOG_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      MILL_CATALOG_LIST = parsed;
      for (const r of parsed) {
        const key = normRolloKey(r.numero_rollo || r.numero_bobina);
        if (key) MILL_CATALOG_BY_KEY.set(key, r);
      }
      console.log(`Catálogo de molino cargado: ${MILL_CATALOG_LIST.length} rollos.`);
    }
  }
} catch (e) {
  console.warn('Aviso: no se pudo cargar rollos_molino.json:', e.message || e);
}

async function fetchAllBobinasFromSupabase() {
  const all = [];
  let offset = 0;
  const pageSize = 1000;
  for (let page = 0; page < 8; page++) {
    const chunk = await supabaseRequest(`bobinas?select=*&order=id.desc&limit=${pageSize}&offset=${offset}`);
    if (!chunk) {
      return page === 0 ? null : all;
    }
    all.push(...chunk);
    if (chunk.length < pageSize) break;
    offset += pageSize;
  }
  return all;
}

function mapBobinasList(list) {
  const cachedInsp = apiCache.inspecciones.data;
  const usedRollos = new Set();
  const printedRollos = new Set();
  if (Array.isArray(cachedInsp)) {
    cachedInsp.forEach(d => {
      const rNum = String(d.numero_rollo || '').trim().toLowerCase();
      const rKey = normRolloKey(d.numero_rollo);
      const bId = String(d.bobina_id || '').trim();
      const area = d.area || '';
      if (area === 'Nanjang' || area === 'Con Asa') {
        if (rNum) usedRollos.add(rNum);
        if (rKey) usedRollos.add('k:' + rKey);
        if (bId) usedRollos.add('id:' + bId);
      } else if (area === 'Flexo') {
        if (rNum) printedRollos.add(rNum);
        if (rKey) printedRollos.add('k:' + rKey);
        if (bId) printedRollos.add('id:' + bId);
      }
    });
  }

  const seenKeys = new Set();
  const mapped = (list || []).map(b => {
    const num = b.numero_rollo || b.numero_bobina || '';
    const numLow = String(num).trim().toLowerCase();
    const normKey = normRolloKey(num);
    if (normKey) seenKeys.add(normKey);
    const idKey = 'id:' + String(b.id).trim();

    let extraMeta = {};
    let humedad = b.porcentaje_humedad;
    let estadoGuardado = b.estado_bobina;
    if (b.area === 'Sin Imprimir' || b.area === 'Impreso' || b.area === 'Utilizado') {
      estadoGuardado = b.area;
    }
    if (typeof b.metros === 'string') {
      const mTrim = b.metros.trim();
      if (mTrim.startsWith('{')) {
        try {
          extraMeta = JSON.parse(mTrim) || {};
          if (extraMeta.porcentaje_humedad !== undefined && extraMeta.porcentaje_humedad !== null && extraMeta.porcentaje_humedad !== '') {
            humedad = parseFloat(extraMeta.porcentaje_humedad);
          }
          if (extraMeta.estado_bobina && !estadoGuardado) {
            estadoGuardado = extraMeta.estado_bobina;
          }
        } catch (_) {}
      } else if (mTrim.includes('|')) {
        const parts = mTrim.split('|');
        if (parts[1] !== undefined && parts[1] !== '') humedad = parseFloat(parts[1]);
        if (parts[2]) estadoGuardado = parts[2];
      }
    }

    // Enriquecer con catálogo de molino si el lote coincide (incluyendo prefijos DR000...)
    const millSeed = normKey ? MILL_CATALOG_BY_KEY.get(normKey) : null;
    const mergedMill = millSeed ? { ...millSeed, ...extraMeta } : extraMeta;

    if ((humedad === undefined || humedad === null || isNaN(humedad)) && mergedMill.porcentaje_humedad !== undefined) {
      humedad = parseFloat(mergedMill.porcentaje_humedad);
    }

    const isUsed = usedRollos.has(numLow) || (normKey && usedRollos.has('k:' + normKey)) || usedRollos.has(idKey);
    const isPrinted = printedRollos.has(numLow) || (normKey && printedRollos.has('k:' + normKey)) || printedRollos.has(idKey);

    if (!estadoGuardado) {
      estadoGuardado = isUsed ? 'Utilizado' : (isPrinted ? 'Impreso' : 'Sin Imprimir');
    } else if (estadoGuardado !== 'Utilizado' && isUsed) {
      estadoGuardado = 'Utilizado';
    }

    const anchoVal = Number(b.ancho_bobina || b.ancho || mergedMill.ancho_bobina || 0) || 80;
    const gramajeVal = Number(b.gramaje || mergedMill.peso_base || mergedMill.gramaje || 0) || 90;

    return {
      ...mergedMill,
      ...b,
      id: b.id,
      numero_rollo: num,
      numero_bobina: num,
      ancho_bobina: anchoVal,
      marca_especificaciones: b.marca_especificaciones || b.proveedor || mergedMill.tipo_papel || '',
      gramaje: gramajeVal,
      peso_base: mergedMill.peso_base !== undefined ? mergedMill.peso_base : gramajeVal,
      porcentaje_humedad: (humedad !== undefined && humedad !== null && !isNaN(humedad)) ? humedad : 5.0,
      fecha_produccion_bobina: b.fecha_produccion_bobina || b.fecha || mergedMill.fecha_produccion_bobina || new Date().toISOString().split('T')[0],
      estado_bobina: estadoGuardado
    };
  });

  // Asegurar que ningún rollo del catálogo de molino falte aunque no esté aún en Supabase
  for (const r of MILL_CATALOG_LIST) {
    const k = normRolloKey(r.numero_rollo);
    if (k && !seenKeys.has(k)) {
      mapped.push({ ...r });
      seenKeys.add(k);
    }
  }
  return mapped;
}

// --- CONFIGURACIÓN SUPABASE EN LA NUBE ---
const SUPABASE_URL = 'https://mowuawcmedfcmbtmeodg.supabase.co/rest/v1';
const SUPABASE_KEY = 'sb_publishable_zdQ5JU1pm9c54u_IE7RsiA_SxvlZQnM';

// --- OCULTAR TEMPORALMENTE MARCAS RESTRINGIDAS (KROGER, KOHLS, MENARDS) ---
const HIDE_BRANDS_TEMPORARILY = false;
const HIDDEN_BRANDS_LIST = ['kroger', 'kohls', "kohl's", 'menards', 'menard'];

function isKrogerServerRecord(item, bobinasMap = null) {
  if (!HIDE_BRANDS_TEMPORARILY || !item) return false;
  const fields = [
    item.marca,
    item.marca_especificaciones,
    item.marca_cliente,
    item.proveedor,
    item.marca_trabajada,
    item.cliente,
    item.notas,
    item.observaciones,
    item.descripcion_defecto
  ];
  for (const f of fields) {
    if (f) {
      const lower = String(f).toLowerCase();
      if (HIDDEN_BRANDS_LIST.some(b => lower.includes(b))) return true;
    }
  }
  if (bobinasMap) {
    const bId = item.bobina_id ? String(item.bobina_id) : '';
    const r1 = String(item.numero_rollo || '').trim().toLowerCase();
    const r2 = String(item.numero_bobina || item.bobina || '').trim().toLowerCase();
    const mFromId = bId && bobinasMap[bId] ? String(bobinasMap[bId]).toLowerCase() : '';
    const mFromR1 = r1 && bobinasMap['rollo:' + r1] ? String(bobinasMap['rollo:' + r1]).toLowerCase() : '';
    const mFromR2 = r2 && bobinasMap['rollo:' + r2] ? String(bobinasMap['rollo:' + r2]).toLowerCase() : '';
    if (
      HIDDEN_BRANDS_LIST.some(b => mFromId.includes(b)) ||
      HIDDEN_BRANDS_LIST.some(b => mFromR1.includes(b)) ||
      HIDDEN_BRANDS_LIST.some(b => mFromR2.includes(b))
    ) return true;
  }
  return false;
}

// --- CACHÉ EN MEMORIA PARA RESPUESTAS INSTANTÁNEAS (< 5ms) ---
const apiCache = {
  bobinas: { data: null, ts: 0 },
  inspecciones: { data: null, ts: 0 },
  personal: { data: null, ts: 0 },
  tarimas: { data: null, ts: 0 },
  embarques: { data: null, ts: 0 }
};
const CACHE_TTL_MS = 300000; // 5 minutos (300,000 ms) para evitar saturación de red y descargas pesadas

function getCached(key) {
  const entry = apiCache[key];
  if (entry && entry.data && (Date.now() - entry.ts < CACHE_TTL_MS)) {
    return entry.data;
  }
  return null;
}

function setCached(key, data) {
  if (apiCache[key]) {
    apiCache[key].data = data;
    apiCache[key].ts = Date.now();
  }
}

function invalidateCache(key) {
  if (key && apiCache[key]) {
    apiCache[key].ts = 0;
  }
}

async function supabaseRequest(endpoint, method = 'GET', body = null) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const headers = {
      'apikey': SUPABASE_KEY,
      'Authorization': `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      'Prefer': 'return=representation'
    };
    const options = { method, headers, signal: controller.signal };
    if (body) options.body = JSON.stringify(body);
    const res = await fetch(`${SUPABASE_URL}/${endpoint}`, options);
    if (!res.ok) {
      const errText = await res.text();
      console.error(`Error Supabase (${method} ${endpoint}):`, errText);
      return null;
    }
    const text = await res.text();
    return text ? JSON.parse(text) : [];
  } catch (e) {
    console.error('Excepción Supabase:', e.message || e);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Respaldo local si no hay red
function readDb() {
  try {
    if (!fs.existsSync(DB_PATH)) {
      return { bobinas: [], inspecciones: [], produccion_personal: [], tarimas: [], embarques: [] };
    }
    const data = fs.readFileSync(DB_PATH, 'utf-8');
    const parsed = JSON.parse(data);
    if (!Array.isArray(parsed.embarques)) parsed.embarques = [];
    return parsed;
  } catch (e) {
    return { bobinas: [], inspecciones: [], produccion_personal: [], tarimas: [], embarques: [] };
  }
}

function writeDb(db) {
  try {
    fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2), 'utf-8');
  } catch (e) {}
}

const server = http.createServer(async (req, res) => {
  // Configurar CORS y anti-caché
  const origin = req.headers.origin || 'https://site--dipapel-group--n4zzxt25zdfd.code.run';
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // --- PROTECCIÓN POR CONTRASEÑA (BASIC AUTH) ---
  const authHeader = req.headers['authorization'];
  if (!authHeader) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Acceso Privado Dipapel"');
    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Acceso Restringido. Se requiere contraseña.');
    return;
  }

  const auth = Buffer.from(authHeader.split(' ')[1] || '', 'base64').toString().split(':');
  const user = auth[0];
  const pass = auth[1];

  // Credenciales de acceso para la empresa y clientes
  const validUser = process.env.APP_USER || 'dipapel';
  const validPass = process.env.APP_PASS || 'calidad2024';
  
  const clienteUser = process.env.CLIENTE_USER || 'mcdonalds';
  const clientePass = process.env.CLIENTE_PASS || 'mcR3visi0n';

  const walmartUser = process.env.WALMART_USER || 'walmart';
  const walmartPass = process.env.WALMART_PASS || 'wmR3visi0n';

  let role = '';
  if (user === validUser && pass === validPass) {
    role = 'admin';
  } else if (user === clienteUser && pass === clientePass) {
    role = 'cliente';
  } else if (user === walmartUser && pass === walmartPass) {
    role = 'cliente_walmart';
  } else {
    res.setHeader('WWW-Authenticate', 'Basic realm="Acceso Privado Dipapel"');
    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Credenciales incorrectas.');
    return;
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;
  const method = req.method;

  if ((role === 'cliente' || role === 'cliente_walmart') && method !== 'GET' && method !== 'OPTIONS') {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Operación no permitida para clientes' }));
    return;
  }

  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  if (method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // --- SERVIR FRONTEND ---
  if (
    pathname === '/' ||
    pathname === '/index.html' ||
    pathname === '/app_portable.html' ||
    pathname === '/cliente_mcdonalds.html' ||
    pathname === '/cliente_walmart.html'
  ) {
    let fileToServe = FILE_PATH;
    if (role === 'cliente') {
      fileToServe = path.join(process.cwd(), 'cliente_mcdonalds.html');
    } else if (role === 'cliente_walmart') {
      fileToServe = path.join(process.cwd(), 'cliente_walmart.html');
    } else if (pathname === '/cliente_mcdonalds.html') {
      fileToServe = path.join(process.cwd(), 'cliente_mcdonalds.html');
    } else if (pathname === '/cliente_walmart.html') {
      fileToServe = path.join(process.cwd(), 'cliente_walmart.html');
    }
    
    fs.readFile(fileToServe, (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Error al leer el archivo portable: ' + err.message);
      } else {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate, max-age=0, proxy-revalidate'
        });
        res.end(data);
      }
    });
    return;
  }

  // --- HELPER BODY RESILIENTE (JSON Y FORMDATA) ---
  const getBody = (req, callback) => {
    let body = '';
    req.on('data', chunk => { body += chunk.toString(); });
    req.on('end', async () => {
      try {
        if (!body || !body.trim()) {
          await callback({});
          return;
        }
        let parsed = null;
        // Caso 1: FormData multipart con name="data"
        if (body.includes('name="data"')) {
          const match = body.match(/name="data"\r?\n\r?\n([\s\S]*?)\r?\n---/);
          if (match && match[1]) {
            parsed = JSON.parse(match[1].trim());
          }
        }
        // Caso 2: URL encoded data=...
        if (!parsed && body.startsWith('data=')) {
          const decoded = decodeURIComponent(body.substring(5));
          parsed = JSON.parse(decoded);
        }
        // Caso 3: Raw JSON
        if (!parsed) {
          parsed = JSON.parse(body);
        }
        await callback(parsed || {});
      } catch (e) {
        // Fallback regex para encontrar objeto JSON dentro del body
        const match = body.match(/\{[\s\S]*\}/);
        if (match) {
          try {
            const parsed = JSON.parse(match[0]);
            await callback(parsed);
            return;
          } catch (_) {}
        }
        console.error('Error procesando body:', e);
        await callback({});
      }
    });
  };

  // --- API BOBINAS ---
  if (pathname === '/api/bobinas') {
    if (method === 'GET') {
      let mapped = getCached('bobinas');
      if (!mapped) {
        let list = await fetchAllBobinasFromSupabase();
        if (!list) {
          const db = readDb();
          mapped = mapBobinasList(db.bobinas || []);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(mapped));
          return;
        }
        mapped = mapBobinasList(list);
        setCached('bobinas', mapped);
      }

      let clientMapped = mapped.filter(b => !isKrogerServerRecord(b));
      if (role === 'cliente') {
        clientMapped = mapped.filter(b => {
           let marca = (b.marca_especificaciones || b.proveedor || b.marca || '').toLowerCase();
           return marca.includes('mcdonalds') || marca.includes('mc donalds');
        }).map(b => {
           const copy = { ...b };
           delete copy.operador;
           delete copy.editado_por;
           delete copy.usuario;
           return copy;
        });
      } else if (role === 'cliente_walmart') {
        clientMapped = [];
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(clientMapped));
    } else if (method === 'POST') {
      getBody(req, async (newBobina) => {
        const num = (newBobina.numero_rollo || newBobina.numero_bobina || '').trim();
        const idStr = String(newBobina.id || Date.now());
        const estado = newBobina.estado_bobina || 'Sin Imprimir';
        const hum = (newBobina.porcentaje_humedad !== undefined && newBobina.porcentaje_humedad !== null && newBobina.porcentaje_humedad !== '') ? newBobina.porcentaje_humedad : null;

        // Conservar parámetros de molino existentes del catálogo o del payload
        const millSeed = MILL_CATALOG_BY_KEY.get(normRolloKey(num)) || {};
        const mergedMeta = {};
        for (const k of MILL_PARAM_KEYS) {
          if (newBobina[k] !== undefined && newBobina[k] !== null && newBobina[k] !== '') {
            mergedMeta[k] = newBobina[k];
          } else if (millSeed[k] !== undefined && millSeed[k] !== null && millSeed[k] !== '') {
            mergedMeta[k] = millSeed[k];
          }
        }
        if (hum !== null) mergedMeta.porcentaje_humedad = hum;
        mergedMeta.estado_bobina = estado;

        const hasMillMeta = Object.keys(mergedMeta).some(k => k !== 'porcentaje_humedad' && k !== 'estado_bobina');
        const metrosPayload = hasMillMeta
          ? JSON.stringify(mergedMeta)
          : `1000|${hum !== null ? hum : ''}|${estado}`;
        
        const itemToSave = {
          id: idStr,
          numero_bobina: num,
          proveedor: newBobina.marca_especificaciones || newBobina.proveedor || mergedMeta.tipo_papel || '',
          ancho: String(newBobina.ancho_bobina || newBobina.ancho || millSeed.ancho_bobina || '80'),
          gramaje: String(newBobina.gramaje || mergedMeta.peso_base || '90'),
          metros: metrosPayload,
          area: estado,
          fecha: newBobina.fecha_produccion_bobina || millSeed.fecha_produccion_bobina || new Date().toISOString().split('T')[0],
          usuario: newBobina.usuario || 'Inspector'
        };

        const responseItem = {
          ...millSeed,
          ...mergedMeta,
          ...newBobina,
          id: itemToSave.id,
          numero_rollo: num,
          numero_bobina: num,
          estado_bobina: estado
        };

        if (Array.isArray(apiCache.bobinas.data)) {
          const normNum = normRolloKey(num);
          const cIdx = apiCache.bobinas.data.findIndex(x =>
            String(x.id) === String(responseItem.id) ||
            String(x.numero_rollo || '').toLowerCase() === num.toLowerCase() ||
            (normNum && normRolloKey(x.numero_rollo) === normNum)
          );
          if (cIdx >= 0) apiCache.bobinas.data[cIdx] = { ...apiCache.bobinas.data[cIdx], ...responseItem };
          else apiCache.bobinas.data.unshift(responseItem);
          apiCache.bobinas.ts = Date.now();
        }
        const db = readDb();
        const idx = db.bobinas.findIndex(x => String(x.id) === String(responseItem.id) || String(x.numero_rollo || '').toLowerCase() === num.toLowerCase());
        if (idx >= 0) db.bobinas[idx] = { ...db.bobinas[idx], ...responseItem };
        else db.bobinas.unshift(responseItem);
        writeDb(db);

        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(responseItem));

        (async () => {
          const existing = await supabaseRequest(`bobinas?select=id&or=(id.eq.${encodeURIComponent(idStr)},numero_bobina.eq.${encodeURIComponent(num)})&limit=1`);
          if (existing && existing.length > 0) {
            const targetId = existing[0].id;
            const patchObj = { ...itemToSave };
            delete patchObj.id;
            await supabaseRequest(`bobinas?id=eq.${encodeURIComponent(targetId)}`, 'PATCH', patchObj);
          } else {
            await supabaseRequest('bobinas', 'POST', itemToSave);
          }
        })().catch(err => console.error('Error async bobinas Supabase:', err));
      });
    }
    return;
  }

  // --- API INSPECCIONES ---
  if (pathname === '/api/inspecciones') {
    if (method === 'GET') {
      let uniqueList = getCached('inspecciones');
      if (!uniqueList) {
        let list = await supabaseRequest('inspecciones?select=*&order=id.desc&limit=600');
        if (!list) {
          const db = readDb();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(db.inspecciones || []));
          return;
        }
        
        const mapped = list.map(item => {
          const d = item.datos || {};
          return {
            ...d,
            id: item.id || d.id,
            bobina_id: d.bobina_id || item.bobina_id,
            area: item.area || d.area,
            maquina: item.maquina || d.maquina,
            operador: d.operador || item.usuario,
            resultado: d.resultado || item.tipo,
            observaciones: d.observaciones || ''
          };
        });

        uniqueList = [];
        const seenIds = new Set();
        for (const item of mapped) {
          if (item && item.id && !seenIds.has(String(item.id))) {
            seenIds.add(String(item.id));
            uniqueList.push(item);
          }
        }
        setCached('inspecciones', uniqueList);
      }

      let bobinasLookup = {};
      if (Array.isArray(apiCache.bobinas.data)) {
        apiCache.bobinas.data.forEach(item => {
          const bd = item.datos || item || {};
          const m = (bd.marca_especificaciones || bd.proveedor || '').toLowerCase();
          bobinasLookup[bd.id || item.id] = m;
          const rNum = (bd.numero_rollo || bd.numero_bobina || '').toLowerCase();
          if (rNum) bobinasLookup['rollo:' + rNum] = m;
        });
      }
      let clientList = uniqueList.filter(i => !isKrogerServerRecord(i, bobinasLookup));
      if (role === 'cliente') {
        clientList = clientList.filter(i => {
           const marca = (i.marca_especificaciones || i.marca_cliente || i.marca || '').toLowerCase();
           return marca.includes('mcdonalds') || marca.includes('mc donalds');
        }).map(i => {
           const copy = { ...i };
           delete copy.operador;
           delete copy.editado_por;
           delete copy.usuario;
           delete copy.carga_realizado_por;
           delete copy.realizado_por;
           return copy;
        });
      } else if (role === 'cliente_walmart') {
        let bobinasList = apiCache.bobinas.data || await supabaseRequest('bobinas?select=*&order=id.desc&limit=500');
        let bobinasMap = {};
        if (bobinasList) {
          bobinasList.forEach(item => {
             const bd = item.datos || item || {};
             const m = (bd.marca_especificaciones || bd.proveedor || '').toLowerCase();
             bobinasMap[bd.id || item.id] = m;
             const rNum = (bd.numero_rollo || bd.numero_bobina || '').toLowerCase();
             if (rNum) bobinasMap['rollo:' + rNum] = m;
          });
        }
        clientList = clientList.filter(i => {
           let marca = (i.marca_especificaciones || i.marca_cliente || i.marca || '').toLowerCase();
           if (!marca) {
             if (i.bobina_id && bobinasMap[i.bobina_id]) marca = bobinasMap[i.bobina_id];
             else if (i.numero_rollo && bobinasMap['rollo:' + String(i.numero_rollo).toLowerCase()]) marca = bobinasMap['rollo:' + String(i.numero_rollo).toLowerCase()];
             else if (i.numero_bobina && bobinasMap['rollo:' + String(i.numero_bobina).toLowerCase()]) marca = bobinasMap['rollo:' + String(i.numero_bobina).toLowerCase()];
           }
           return marca.includes('walmart') || marca.includes('wal-mart');
        }).map(i => {
           const copy = { ...i };
           delete copy.operador;
           delete copy.editado_por;
           delete copy.usuario;
           delete copy.carga_realizado_por;
           delete copy.realizado_por;
           delete copy.maquina;
           delete copy.banda;
           return copy;
        });
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(clientList));
    } else if (method === 'POST') {
      getBody(req, async (parsedBody) => {
        let payload = parsedBody;
        if (parsedBody && parsedBody.data) {
          payload = typeof parsedBody.data === 'string' ? JSON.parse(parsedBody.data) : parsedBody.data;
        }

        const id = String(payload.id || Date.now());
        const itemToSave = {
          id,
          area: payload.area || 'Flexo',
          maquina: payload.maquina || 'M-1',
          tipo: payload.resultado || 'Aprobado',
          datos: payload,
          fecha: new Date().toISOString(),
          usuario: payload.operador || 'Inspector'
        };

        const responseItem = { ...payload, id };

        if (Array.isArray(apiCache.inspecciones.data)) {
          const cIdx = apiCache.inspecciones.data.findIndex(x => String(x.id) === id);
          if (cIdx >= 0) apiCache.inspecciones.data[cIdx] = responseItem;
          else apiCache.inspecciones.data.unshift(responseItem);
          apiCache.inspecciones.ts = Date.now();
        }
        const db = readDb();
        db.inspecciones.unshift(responseItem);
        writeDb(db);

        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(responseItem));

        supabaseRequest('inspecciones', 'POST', itemToSave).catch(err => console.error('Error async inspecciones Supabase:', err));
      });
    } else if (method === 'PUT' || method === 'PATCH') {
      const id = parsedUrl.searchParams.get('id');
      getBody(req, async (parsedBody) => {
        if (!id) {
          res.writeHead(400); res.end(JSON.stringify({ error: 'Falta ID' }));
          return;
        }
        let payload = parsedBody;
        if (parsedBody && parsedBody.data) {
          payload = typeof parsedBody.data === 'string' ? JSON.parse(parsedBody.data) : parsedBody.data;
        }
        const itemToSave = {
          area: payload.area || 'Flexo',
          maquina: payload.maquina || 'M-1',
          tipo: payload.resultado || 'Aprobado',
          datos: payload,
          fecha: payload.fecha_registro || new Date().toISOString(),
          usuario: payload.operador || 'Inspector'
        };
        if (Array.isArray(apiCache.inspecciones.data)) {
          const cIdx = apiCache.inspecciones.data.findIndex(i => String(i.id) === String(id));
          if (cIdx >= 0) apiCache.inspecciones.data[cIdx] = { ...payload, id };
        }
        const db = readDb();
        const idx = db.inspecciones.findIndex(i => String(i.id) === String(id));
        if (idx >= 0) {
          db.inspecciones[idx] = { ...payload, id };
          writeDb(db);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        supabaseRequest(`inspecciones?id=eq.${id}`, 'PATCH', itemToSave).catch(() => {});
      });
    } else if (method === 'DELETE') {
      const id = parsedUrl.searchParams.get('id');
      if (id) {
        if (Array.isArray(apiCache.inspecciones.data)) {
          apiCache.inspecciones.data = apiCache.inspecciones.data.filter(ins => String(ins.id) !== String(id));
        }
        const db = readDb();
        db.inspecciones = db.inspecciones.filter(ins => String(ins.id) !== String(id));
        writeDb(db);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        supabaseRequest(`inspecciones?id=eq.${id}`, 'DELETE').catch(() => {});
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Falta ID' }));
      }
    }
    return;
  }

  // --- API PERSONAL ---
  if (pathname === '/api/produccion/personal') {
    if (method === 'GET') {
      if (role === 'cliente' || role === 'cliente_walmart') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([]));
        return;
      }
      let mapped = getCached('personal');
      if (!mapped) {
        let list = await supabaseRequest('personal?select=*&order=id.desc&limit=500');
        if (!list) {
          const db = readDb();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(db.produccion_personal || []));
          return;
        }
        mapped = list.map(item => {
          if (item.datos) return item.datos;
          if (item.puesto && typeof item.puesto === 'string' && item.puesto.startsWith('{')) {
            try { return JSON.parse(item.puesto); } catch (_) {}
          }
          return item;
        });
        setCached('personal', mapped);
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(mapped.filter(p => !isKrogerServerRecord(p))));
    } else if (method === 'POST') {
      getBody(req, async (newItem) => {
        const id = String(newItem.id || Date.now());
        newItem.id = newItem.id || id;
        const itemToSave = {
          id,
          nombre: newItem.operador || newItem.nombre || '',
          puesto: JSON.stringify(newItem),
          turno: newItem.turno || 'Dia',
          fecha: newItem.fecha || new Date().toISOString().split('T')[0]
        };

        if (Array.isArray(apiCache.personal.data)) {
          const cIdx = apiCache.personal.data.findIndex(p => String(p.id) === id);
          if (cIdx >= 0) apiCache.personal.data[cIdx] = newItem;
          else apiCache.personal.data.unshift(newItem);
          apiCache.personal.ts = Date.now();
        }
        const db = readDb();
        db.produccion_personal.unshift(newItem);
        writeDb(db);

        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(newItem));

        (async () => {
          const existing = await supabaseRequest(`personal?select=id&id=eq.${encodeURIComponent(id)}&limit=1`);
          if (existing && existing.length > 0) {
            const patchData = { ...itemToSave };
            delete patchData.id;
            await supabaseRequest(`personal?id=eq.${encodeURIComponent(id)}`, 'PATCH', patchData);
          } else {
            await supabaseRequest('personal', 'POST', itemToSave);
          }
        })().catch(err => console.error('Error async personal Supabase:', err));
      });
    } else if (method === 'DELETE') {
      const id = parsedUrl.searchParams.get('id');
      if (id) {
        if (Array.isArray(apiCache.personal.data)) {
          apiCache.personal.data = apiCache.personal.data.filter(p => String(p.id) !== String(id));
        }
        const db = readDb();
        db.produccion_personal = db.produccion_personal.filter(p => String(p.id) !== String(id));
        writeDb(db);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        supabaseRequest(`personal?id=eq.${encodeURIComponent(id)}`, 'DELETE').catch(() => {});
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Falta ID' }));
      }
    }
    return;
  }

  // --- API BOLSAS / TARIMAS ---
  if (pathname === '/api/tarimas' || pathname === '/api/produccion/bolsas') {
    if (method === 'GET') {
      let mapped = getCached('tarimas');
      if (!mapped) {
        let list = await supabaseRequest('bolsas?select=*&maquina=neq.__EMBARQUE__&order=id.desc&limit=600');
        if (!list) {
          const db = readDb();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(db.tarimas || []));
          return;
        }
        mapped = list.map(item => {
          if (!item) return null;
          let d = null;
          if (item.datos) {
            d = typeof item.datos === 'string' ? (() => { try { return JSON.parse(item.datos); } catch (_) { return null; } })() : item.datos;
          } else if (item.tipo_bolsa) {
            if (typeof item.tipo_bolsa === 'string' && item.tipo_bolsa.startsWith('{')) {
              try { d = JSON.parse(item.tipo_bolsa); } catch (_) { d = null; }
            } else if (typeof item.tipo_bolsa === 'object') {
              d = item.tipo_bolsa;
            }
          }
          return d && typeof d === 'object' ? { ...item, ...d, id: d.id || item.id } : item;
        }).filter(item => item && item._record_type !== 'embarque' && item.maquina !== '__EMBARQUE__');
        setCached('tarimas', mapped);
      }

      // Enriquecer tarimas sin marca usando la caché en memoria (sin bloquear con descargas extra)
      let bobinasList = apiCache.bobinas.data || [];
      let inspList = apiCache.inspecciones.data || [];
      let bobinasMap = {};
      if (Array.isArray(bobinasList)) {
        bobinasList.forEach(item => {
           const bd = item.datos || item || {};
           const m = String(bd.marca_especificaciones || bd.proveedor || bd.marca || '').trim();
           if (m) {
             bobinasMap[String(bd.id || item.id)] = m;
             const rNum = String(bd.numero_rollo || bd.numero_bobina || '').trim().toLowerCase();
             if (rNum) bobinasMap['rollo:' + rNum] = m;
           }
        });
      }
      if (Array.isArray(inspList)) {
        inspList.forEach(rawItem => {
          const d = rawItem.datos || rawItem || {};
          const m = String(d.marca_especificaciones || d.marca_cliente || d.marca || '').trim();
          const rNum = String(d.numero_rollo || d.numero_bobina || '').trim().toLowerCase();
          if (m && rNum && !bobinasMap['rollo:' + rNum]) {
            bobinasMap['rollo:' + rNum] = m;
          }
          if (m && d.bobina_id && !bobinasMap[String(d.bobina_id)]) {
            bobinasMap[String(d.bobina_id)] = m;
          }
        });
      }

      mapped = mapped.map(b => {
        if (!b) return b;
        let marca = String(b.marca || b.marca_especificaciones || b.marca_cliente || b.proveedor || '').trim();
        if (!marca) {
          const r1 = String(b.numero_rollo || '').trim().toLowerCase();
          const r2 = String(b.bobina || '').trim().toLowerCase();
          if (b.bobina_id && bobinasMap[String(b.bobina_id)]) {
            marca = bobinasMap[String(b.bobina_id)];
          } else if (r1 && bobinasMap['rollo:' + r1]) {
            marca = bobinasMap['rollo:' + r1];
          } else if (r2 && bobinasMap['rollo:' + r2]) {
            marca = bobinasMap['rollo:' + r2];
          }
          if (marca) {
            return { ...b, marca };
          }
        }
        return b;
      });

      let clientMapped = mapped.filter(b => !isKrogerServerRecord(b, bobinasMap));
      if (role === 'cliente' || role === 'cliente_walmart') {
        clientMapped = mapped.filter(b => {
           if (!b || (!b.codigo_liberacion && !b.codigo_tarima && !b.bolsas_producidas)) return false;
           let marca = String(b.marca || b.marca_especificaciones || b.marca_cliente || b.proveedor || '').toLowerCase();
           if (role === 'cliente_walmart') {
             return marca.includes('walmart') || marca.includes('wal-mart');
           }
           return marca.includes('mcdonalds') || marca.includes('mc donalds');
        }).map(b => {
           const copy = { ...b };
           if (role === 'cliente_walmart' && !copy.marca) copy.marca = 'WALMART';
           delete copy.operador;
           delete copy.editado_por;
           delete copy.usuario;
           delete copy.carga_realizado_por;
           delete copy.realizado_por;
           if (role === 'cliente_walmart') {
             delete copy.maquina;
             delete copy.banda;
           }
           return copy;
        });
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(clientMapped));
    } else if (method === 'POST') {
      getBody(req, async (newItem) => {
        const id = String(newItem.id || Date.now());
        newItem.id = newItem.id || id;
        const itemToSave = {
          id,
          maquina: newItem.maquina || newItem.banda || '',
          tipo_bolsa: JSON.stringify(newItem),
          cantidad: String(newItem.numero_tarima_dia || newItem.bolsas_producidas || 1),
          operador: newItem.operador || '',
          fecha: newItem.fecha_registro || new Date().toISOString()
        };

        if (Array.isArray(apiCache.tarimas.data)) {
          const cIdx = apiCache.tarimas.data.findIndex(t => String(t.id) === id);
          if (cIdx >= 0) apiCache.tarimas.data[cIdx] = newItem;
          else apiCache.tarimas.data.unshift(newItem);
          apiCache.tarimas.ts = Date.now();
        }
        const db = readDb();
        db.tarimas.unshift(newItem);
        writeDb(db);

        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(newItem));

        (async () => {
          const existing = await supabaseRequest(`bolsas?select=id&id=eq.${encodeURIComponent(id)}&limit=1`);
          if (existing && existing.length > 0) {
            const patchData = { ...itemToSave };
            delete patchData.id;
            await supabaseRequest(`bolsas?id=eq.${encodeURIComponent(id)}`, 'PATCH', patchData);
          } else {
            await supabaseRequest('bolsas', 'POST', itemToSave);
          }
        })().catch(err => console.error('Error async tarimas Supabase:', err));
      });
    } else if (method === 'DELETE') {
      const id = parsedUrl.searchParams.get('id');
      if (id) {
        if (Array.isArray(apiCache.tarimas.data)) {
          apiCache.tarimas.data = apiCache.tarimas.data.filter(t => String(t.id) !== String(id));
        }
        const db = readDb();
        db.tarimas = db.tarimas.filter(t => String(t.id) !== String(id));
        writeDb(db);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        supabaseRequest(`bolsas?id=eq.${encodeURIComponent(id)}`, 'DELETE').catch(() => {});
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Falta ID' }));
      }
    }
    return;
  }

  // --- API EMBARQUES ---
  if (pathname === '/api/embarques') {
    if (method === 'GET') {
      let mapped = getCached('embarques');
      if (!mapped) {
        let list = await supabaseRequest('bolsas?select=*&maquina=eq.__EMBARQUE__&order=id.desc&limit=500');
        if (!list) {
          const db = readDb();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(db.embarques || []));
          return;
        }
        mapped = list.map(item => {
          if (!item) return null;
          let d = null;
          if (item.datos) {
            d = typeof item.datos === 'string' ? JSON.parse(item.datos) : item.datos;
          } else if (item.tipo_bolsa) {
            if (typeof item.tipo_bolsa === 'string' && item.tipo_bolsa.startsWith('{')) {
              try { d = JSON.parse(item.tipo_bolsa); } catch (_) { d = null; }
            } else if (typeof item.tipo_bolsa === 'object') {
              d = item.tipo_bolsa;
            }
          }
          return d && typeof d === 'object' ? { ...item, ...d, id: d.id || item.id } : item;
        }).filter(Boolean);
        setCached('embarques', mapped);
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(mapped.filter(e => !isKrogerServerRecord(e))));
    } else if (method === 'POST') {
      getBody(req, async (newItem) => {
        const id = String(newItem.id || ('emb_' + Date.now()));
        const payload = { ...newItem, id, _record_type: 'embarque', maquina: '__EMBARQUE__' };
        const itemToSave = {
          id,
          maquina: '__EMBARQUE__',
          tipo_bolsa: JSON.stringify(payload),
          cantidad: String(payload.numero_factura || payload.numero_po || '1'),
          operador: payload.registrado_por || payload.usuario || '',
          fecha: payload.fecha_programada || new Date().toISOString().split('T')[0]
        };

        if (Array.isArray(apiCache.embarques.data)) {
          const cIdx = apiCache.embarques.data.findIndex(e => String(e.id) === id);
          if (cIdx >= 0) apiCache.embarques.data[cIdx] = payload;
          else apiCache.embarques.data.unshift(payload);
          apiCache.embarques.ts = Date.now();
        }
        const db = readDb();
        const idx = db.embarques.findIndex(e => String(e.id) === id);
        if (idx >= 0) db.embarques[idx] = payload;
        else db.embarques.unshift(payload);
        writeDb(db);

        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));

        (async () => {
          const existing = await supabaseRequest(`bolsas?select=id&id=eq.${encodeURIComponent(id)}&limit=1`);
          if (existing && existing.length > 0) {
            const patchData = { ...itemToSave };
            delete patchData.id;
            await supabaseRequest(`bolsas?id=eq.${encodeURIComponent(id)}`, 'PATCH', patchData);
          } else {
            await supabaseRequest('bolsas', 'POST', itemToSave);
          }
        })().catch(err => console.error('Error async embarques Supabase:', err));
      });
    } else if (method === 'DELETE') {
      const id = parsedUrl.searchParams.get('id');
      if (id) {
        if (Array.isArray(apiCache.embarques.data)) {
          apiCache.embarques.data = apiCache.embarques.data.filter(e => String(e.id) !== String(id));
        }
        const db = readDb();
        db.embarques = (db.embarques || []).filter(e => String(e.id) !== String(id));
        writeDb(db);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        supabaseRequest(`bolsas?id=eq.${encodeURIComponent(id)}`, 'DELETE').catch(() => {});
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Falta ID' }));
      }
    }
    return;
  }

  // 404 por defecto
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Ruta no encontrada' }));
});

async function warmupSupabaseCache() {
  try {
    console.log('Precargando caché desde Supabase...');
    const [bob, insp, pers, tar, emb] = await Promise.all([
      fetchAllBobinasFromSupabase(),
      supabaseRequest('inspecciones?select=datos&order=id.desc&limit=600'),
      supabaseRequest('personal?select=*&order=id.desc&limit=500'),
      supabaseRequest('bolsas?select=*&maquina=neq.__EMBARQUE__&order=id.desc&limit=600'),
      supabaseRequest('bolsas?select=*&maquina=eq.__EMBARQUE__&order=id.desc&limit=500')
    ]);
    if (Array.isArray(insp)) {
      setCached('inspecciones', insp.map(item => item.datos || item).filter(Boolean));
      console.log(`Caché inspecciones: ${insp.length}`);
    }
    if (Array.isArray(bob)) {
      const mappedBob = mapBobinasList(bob);
      setCached('bobinas', mappedBob);
      console.log(`Caché bobinas: ${mappedBob.length}`);
    } else if (MILL_CATALOG_LIST.length > 0) {
      setCached('bobinas', mapBobinasList([]));
      console.log(`Caché bobinas (catálogo molino): ${apiCache.bobinas.data.length}`);
    }
    if (Array.isArray(pers)) {
      setCached('personal', pers.map(item => {
        if (item.datos) return item.datos;
        if (item.puesto && typeof item.puesto === 'string' && item.puesto.startsWith('{')) {
          try { return JSON.parse(item.puesto); } catch (_) {}
        }
        return item;
      }));
      console.log(`Caché personal: ${pers.length}`);
    }
    if (Array.isArray(tar)) {
      setCached('tarimas', tar.map(item => {
        if (item.datos) return item.datos;
        if (item.tipo_bolsa && typeof item.tipo_bolsa === 'string' && item.tipo_bolsa.startsWith('{')) {
          try { return JSON.parse(item.tipo_bolsa); } catch (_) {}
        }
        return item;
      }).filter(item => item && item._record_type !== 'embarque' && item.maquina !== '__EMBARQUE__'));
      console.log(`Caché tarimas: ${apiCache.tarimas.data.length}`);
    }
    if (Array.isArray(emb)) {
      setCached('embarques', emb.map(item => {
        if (item.datos) return item.datos;
        if (item.tipo_bolsa && typeof item.tipo_bolsa === 'string' && item.tipo_bolsa.startsWith('{')) {
          try { return JSON.parse(item.tipo_bolsa); } catch (_) {}
        }
        return item;
      }).filter(Boolean));
      console.log(`Caché embarques: ${apiCache.embarques.data.length}`);
    }
  } catch (e) {
    console.error('Error precargando caché de Supabase:', e.message || e);
  }
}

server.listen(PORT, () => {
  console.log(`Servidor Dipapel con Supabase corriendo en el puerto ${PORT}`);
  warmupSupabaseCache();
});
