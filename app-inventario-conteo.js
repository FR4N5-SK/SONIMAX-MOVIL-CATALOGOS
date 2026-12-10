/**
 * SONIMAX MÓVIL - Módulo de Filtros, Conteo Físico y Auditoría de Inventario
 * =========================================================================
 * Características:
 * 1. Admin: Configuración de filtros por precio mínimo (GMayor), cantidad/stock y depósitos activos.
 * 2. Inventario: Lista de productos filtrados por depósito con bloqueo de campo de cantidad al ingresar.
 * 3. Inventario: Apartado "Productos Listos - Depósito [X]" que acumula los conteos del día.
 * 4. Inventario: Envío final de jornada ("Enviar Cantidades") guardado en la base de datos como pedido/sesión
 *    con nombre, usuario, depósito, fecha, hora y detalle de diferencias.
 * 5. Admin: Panel de auditoría para filtrar por día, fecha, mes, depósito y usuario con exportación a Excel (.xlsx).
 */

(function () {
  'use strict';

  // ============================================================
  // CONSTANTES Y CONFIGURACIÓN LOCAL
  // ============================================================
  const STORAGE_FILTER_KEY = 'sonimax_inv_filter_config_v1';
  const STORAGE_READY_PREFIX = 'sonimax_inv_ready_dep_';
  const STORAGE_VALERY_PREFIX = 'sonimax_inv_valery_dep_';
  const STORAGE_SENT_PREFIX = 'sonimax_inv_sent_dep_';
  const STORAGE_SESSIONS_BACKUP = 'sonimax_inv_sessions_history_v1';

  // Configuración predeterminada de filtros y estado global de conteo
  const DEFAULT_FILTER_CONFIG = {
    active: false,
    minPrice: 0, // Sobre precio_gmayor
    maxPrice: null,
    minStock: 1, // Por defecto filtrar agotados
    maxStock: null,
    minTotalValue: 0, // Sumatoria de cantidad * precio GMayor >= monto (ej. $700)
    sortByPrice: 'none',   // [NUEVO] 'none' | 'desc' (mayor a menor) | 'asc' (menor a mayor)
    productLimit: 0,       // [NUEVO] 0 = sin límite, N = mostrar los primeros N productos
    deposits: ['A', 'B', 'C', 'D', 'E', 'PLANTA BAJA', 'PISO VENTA'],
    valeryProducts: {},    // [GLOBAL EN NUBE] { [deposito]: [items nuevos...] }
    readyProducts: {},     // [GLOBAL EN NUBE] { [deposito]: [items nuevos...] }
    sentProducts: {}       // [GLOBAL EN NUBE] { [deposito]: [items ya enviados en pedidos...] }
  };

  // Estado en memoria
  let currentFilterConfig = { ...DEFAULT_FILTER_CONFIG };
  let currentActiveTab = 'pending'; // 'pending' | 'ready' | 'valery' | 'sent'
  let cachedSessions = [];

  // Control de sincronización fuera de línea y protección contra sobreescritura
  let lastLocalMutationTime = 0;
  let cloudSyncTimer = null;
  let isCloudSyncInProgress = false;
  let hasPendingCloudSync = false;

  // Helper de timeout para llamadas a la red (evita bloqueos si la señal WiFi es lenta o cae en depósitos)
  function withTimeout(promise, ms = 6000) {
    return Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Network timeout')), ms))
    ]);
  }

  // Fusiona listas locales y de la nube protegiendo las ediciones locales más recientes por timestamp
  function mergeItemsByRecency(localList, cloudList) {
    if (!Array.isArray(localList)) localList = [];
    if (!Array.isArray(cloudList)) cloudList = [];
    const map = new Map();

    cloudList.forEach(it => {
      if (it && it.codigo) {
        map.set((it.codigo || '').trim().toUpperCase(), it);
      }
    });

    localList.forEach(it => {
      if (it && it.codigo) {
        const c = (it.codigo || '').trim().toUpperCase();
        if (!map.has(c)) {
          map.set(c, it);
        } else {
          const cloudIt = map.get(c);
          const localTime = new Date(it.timestamp || it.updated_at || 0).getTime();
          const cloudTime = new Date(cloudIt.timestamp || cloudIt.updated_at || 0).getTime();
          if (!cloudIt.timestamp || localTime >= cloudTime) {
            map.set(c, it); // Conserva la edición local si es más reciente o igual
          }
        }
      }
    });

    return Array.from(map.values());
  }

  // Fusiona histórico de pedidos enviados por folio y código
  function mergeSentItems(localList, cloudList) {
    if (!Array.isArray(localList)) localList = [];
    if (!Array.isArray(cloudList)) cloudList = [];
    const map = new Map();

    cloudList.forEach(it => {
      if (it && it.codigo) {
        const k = (it.codigo || '').trim().toUpperCase() + '_' + (it.folio || '');
        map.set(k, it);
      }
    });

    localList.forEach(it => {
      if (it && it.codigo) {
        const k = (it.codigo || '').trim().toUpperCase() + '_' + (it.folio || '');
        if (!map.has(k)) {
          map.set(k, it);
        } else {
          const cloudIt = map.get(k);
          const localTime = new Date(it.timestamp || it.fechaEnvio || 0).getTime();
          const cloudTime = new Date(cloudIt.timestamp || cloudIt.fechaEnvio || 0).getTime();
          if (localTime >= cloudTime) map.set(k, it);
        }
      }
    });

    return Array.from(map.values());
  }

  // Programa sincronización asíncrona hacia Supabase (agrupa múltiples conteos y no traba la app)
  function scheduleCloudSync(delayMs = 800) {
    lastLocalMutationTime = Date.now();
    hasPendingCloudSync = true;
    if (cloudSyncTimer) clearTimeout(cloudSyncTimer);

    cloudSyncTimer = setTimeout(async () => {
      if (isCloudSyncInProgress) return;
      isCloudSyncInProgress = true;
      hasPendingCloudSync = false;
      try {
        await withTimeout(saveInventoryFilterConfig({
          readyProducts: currentFilterConfig.readyProducts,
          valeryProducts: currentFilterConfig.valeryProducts,
          sentProducts: currentFilterConfig.sentProducts
        }), 12000);
      } catch (err) {
        console.warn('[INV-SYNC] Sincronización en segundo plano pospuesta (red inestable):', err.message || err);
        hasPendingCloudSync = true;
      } finally {
        isCloudSyncInProgress = false;
      }
    }, delayMs);
  }

  // Helper robusto para obtener fecha local en formato YYYY-MM-DD sin desajuste UTC
  function getLocalDateStr(d) {
    const dt = d ? (typeof d === 'string' ? new Date(d) : d) : new Date();
    if (isNaN(dt.getTime())) return '';
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const day = String(dt.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + day;
  }

  // ============================================================
  // OBTENER DEPÓSITO ACTIVO (ROBUSTO Y SINCRONIZADO)
  // ============================================================
  function getCurrentDeposit() {
    let dept = window.currentDepartment;
    if (!dept || dept === 'all') {
      const activeBtn = document.querySelector('.dept-button.active, .sidebar-dept-btn.active');
      if (activeBtn && activeBtn.dataset && activeBtn.dataset.dept) {
        dept = activeBtn.dataset.dept;
        window.currentDepartment = dept;
      }
    }
    if (dept && dept.startsWith('inv_')) {
      return dept.replace('inv_', '').trim().toUpperCase();
    }
    return (dept || 'unassigned').trim().toUpperCase();
  }

  // ============================================================
  // CLIENTES DE SUPABASE ACTIVOS (SOPORTE MULTI-SERVIDOR / PLAN PRO)
  // ============================================================
  function getSupabaseProClient() {
    return window.supabaseOldClient || window.supabaseClient || null;
  }

  function getActiveSupabaseClients() {
    const clients = [];
    if (window.supabaseOldClient) clients.push(window.supabaseOldClient);
    if (window.supabaseClient && window.supabaseClient !== window.supabaseOldClient) {
      clients.push(window.supabaseClient);
    }
    return clients;
  }

  // Guarda únicamente las reglas de filtro (ligero) en localStorage para evitar QuotaExceededError
  function saveFilterConfigLocalBackup(cfg) {
    try {
      const lightConfig = {
        active: Boolean(cfg.active),
        minPrice: Number(cfg.minPrice) || 0,
        maxPrice: cfg.maxPrice !== null && cfg.maxPrice !== undefined ? cfg.maxPrice : null,
        minStock: cfg.minStock !== null && cfg.minStock !== undefined ? cfg.minStock : 1,
        maxStock: cfg.maxStock !== null && cfg.maxStock !== undefined ? cfg.maxStock : null,
        minTotalValue: Number(cfg.minTotalValue) || 0,
        sortByPrice: cfg.sortByPrice || 'none',
        productLimit: parseInt(cfg.productLimit) || 0,
        deposits: Array.isArray(cfg.deposits) ? cfg.deposits : DEFAULT_FILTER_CONFIG.deposits,
        filtersUpdatedAt: Number(cfg.filtersUpdatedAt || 0)
      };
      localStorage.setItem(STORAGE_FILTER_KEY, JSON.stringify(lightConfig));
    } catch (e) {
      console.warn('[INV-FILTER] No se pudo guardar respaldo local de filtros:', e);
    }
  }

  // ============================================================
  // GESTIÓN DE CONFIGURACIÓN DE FILTROS (ADMIN)
  // ============================================================

  /**
   * Carga la configuración de filtros desde Supabase Pro (fuente principal) o localStorage
   */
  async function loadInventoryFilterConfig() {
    try {
      // 1. Intentar cargar desde respaldo local primero (inmediato)
      const localBackup = localStorage.getItem(STORAGE_FILTER_KEY);
      if (localBackup) {
        try {
          const parsed = JSON.parse(localBackup);
          const { valeryProducts: _v, readyProducts: _r, sentProducts: _s, ...lightParsed } = parsed || {};
          currentFilterConfig = { ...currentFilterConfig, ...lightParsed };
        } catch (e) {
          console.warn('[INV-FILTER] Error parseando respaldo local:', e);
        }
      }

      // 2. Cargar desde Supabase Pro (Plan Pro - tuqwzrsgczhgmfnfmryw) primero, o respaldo si es necesario
      const clients = getActiveSupabaseClients();
      let bestFilterTs = 0;
      let bestCloudData = null;
      let anyUpdated = false;

      for (const client of clients) {
        try {
          const { data, error } = await client
            .from('inventory_config')
            .select('*')
            .eq('id', 1)
            .maybeSingle();

          if (!error && data) {
            const hasInventoryFilters = typeof data.filter_active !== 'undefined'
              || (data.filter_settings && typeof data.filter_settings === 'object' && 'active' in data.filter_settings);
            const cloudFilterTs = Number((data.filter_settings && data.filter_settings.filtersUpdatedAt) || 0)
              || (data.updated_at ? new Date(data.updated_at).getTime() : 0);

            // Elegir la configuración de filtros más reciente entre servidores que SÍ tengan columnas de filtros (ej. Supabase Pro)
            if (hasInventoryFilters && (!bestCloudData || cloudFilterTs >= bestFilterTs)) {
              bestFilterTs = cloudFilterTs;
              bestCloudData = data;
            }

            if (data.filter_settings && typeof data.filter_settings === 'object') {
              const { valeryProducts: cValery, readyProducts: cReady, sentProducts: cSent } = data.filter_settings;

              // Sincronizar listas globales de Valery de forma inteligente por fecha/timestamp
              if (cValery && typeof cValery === 'object') {
                if (!currentFilterConfig.valeryProducts) currentFilterConfig.valeryProducts = {};
                for (const [dep, cloudVList] of Object.entries(cValery)) {
                  if (Array.isArray(cloudVList)) {
                    let localV = [];
                    try {
                      const raw = localStorage.getItem(getStorageValeryKey(dep));
                      localV = raw ? JSON.parse(raw) : [];
                    } catch (e) {}
                    const mergedV = mergeItemsByRecency(localV, cloudVList);
                    currentFilterConfig.valeryProducts[dep] = mergedV;
                    try {
                      localStorage.setItem(getStorageValeryKey(dep), JSON.stringify(mergedV));
                    } catch (e) {}
                  }
                }
                anyUpdated = true;
              }

              // Sincronizar listas globales de Listos de forma inteligente por fecha/timestamp
              if (cReady && typeof cReady === 'object') {
                if (!currentFilterConfig.readyProducts) currentFilterConfig.readyProducts = {};
                for (const [dep, cloudRList] of Object.entries(cReady)) {
                  if (Array.isArray(cloudRList)) {
                    let localR = [];
                    try {
                      const raw = localStorage.getItem(getStorageReadyKey(dep));
                      localR = raw ? JSON.parse(raw) : [];
                    } catch (e) {}
                    const mergedR = mergeItemsByRecency(localR, cloudRList);
                    currentFilterConfig.readyProducts[dep] = mergedR;
                    try {
                      localStorage.setItem(getStorageReadyKey(dep), JSON.stringify(mergedR));
                    } catch (e) {}
                  }
                }
                anyUpdated = true;
              }

              // Sincronizar listas globales de Ya Enviados de forma acumulativa
              if (cSent && typeof cSent === 'object') {
                if (!currentFilterConfig.sentProducts) currentFilterConfig.sentProducts = {};
                for (const [dep, cloudSList] of Object.entries(cSent)) {
                  if (Array.isArray(cloudSList)) {
                    let localS = [];
                    try {
                      const raw = localStorage.getItem(getStorageSentKey(dep));
                      localS = raw ? JSON.parse(raw) : [];
                    } catch (e) {}
                    const mergedS = mergeSentItems(localS, cloudSList);
                    currentFilterConfig.sentProducts[dep] = mergedS;
                    try {
                      localStorage.setItem(getStorageSentKey(dep), JSON.stringify(mergedS));
                    } catch (e) {}
                  }
                }
                anyUpdated = true;
              }
            }

            // Si ya encontramos la configuración completa en Supabase Pro, no hace falta esperar otro servidor
            if (hasInventoryFilters && client === window.supabaseOldClient) {
              break;
            }
          }
        } catch (clientErr) {
          console.warn('[INV-FILTER] Aviso probando cliente Supabase:', clientErr);
        }
      }

      if (bestCloudData) {
        const localFilterTs = Number(currentFilterConfig.filtersUpdatedAt || 0);
        const cloudFilterTs = Number((bestCloudData.filter_settings && bestCloudData.filter_settings.filtersUpdatedAt) || 0)
          || (bestCloudData.updated_at ? new Date(bestCloudData.updated_at).getTime() : 0);
        const recentlyMutatedLocally = lastLocalMutationTime > 0 && (Date.now() - lastLocalMutationTime < 15000);

        // En carga inicial o si la nube es más reciente/igual, Supabase Pro es la fuente de verdad
        if (!recentlyMutatedLocally || localFilterTs === 0 || cloudFilterTs >= localFilterTs) {
          if (bestCloudData.filter_settings && typeof bestCloudData.filter_settings === 'object') {
            const { valeryProducts: _v, readyProducts: _r, sentProducts: _s, ...generalSettings } = bestCloudData.filter_settings;
            currentFilterConfig = { ...currentFilterConfig, ...generalSettings };
          }
          if (typeof bestCloudData.filter_active !== 'undefined' && bestCloudData.filter_active !== null) {
            currentFilterConfig.active = Boolean(bestCloudData.filter_active);
          }
          if (typeof bestCloudData.filter_min_price !== 'undefined' && bestCloudData.filter_min_price !== null) {
            currentFilterConfig.minPrice = parseFloat(bestCloudData.filter_min_price) || 0;
          }
          if (typeof bestCloudData.filter_max_price !== 'undefined' && bestCloudData.filter_max_price !== null) {
            currentFilterConfig.maxPrice = bestCloudData.filter_max_price ? parseFloat(bestCloudData.filter_max_price) : null;
          }
          if (typeof bestCloudData.filter_min_stock !== 'undefined' && bestCloudData.filter_min_stock !== null) {
            currentFilterConfig.minStock = parseInt(bestCloudData.filter_min_stock) || 0;
          }
          if (typeof bestCloudData.filter_max_stock !== 'undefined' && bestCloudData.filter_max_stock !== null) {
            currentFilterConfig.maxStock = bestCloudData.filter_max_stock ? parseInt(bestCloudData.filter_max_stock) : null;
          }
          if (typeof bestCloudData.filter_min_total_value !== 'undefined' && bestCloudData.filter_min_total_value !== null) {
            currentFilterConfig.minTotalValue = parseFloat(bestCloudData.filter_min_total_value) || 0;
          }
          if (bestCloudData.filter_deposits && Array.isArray(bestCloudData.filter_deposits)) {
            currentFilterConfig.deposits = bestCloudData.filter_deposits;
          }
          if (typeof bestCloudData.filter_sort_by_price !== 'undefined' && bestCloudData.filter_sort_by_price !== null) {
            currentFilterConfig.sortByPrice = bestCloudData.filter_sort_by_price;
          }
          if (typeof bestCloudData.filter_product_limit !== 'undefined' && bestCloudData.filter_product_limit !== null) {
            currentFilterConfig.productLimit = parseInt(bestCloudData.filter_product_limit) || 0;
          }
          anyUpdated = true;
        }
      }

      if (anyUpdated) {
        saveFilterConfigLocalBackup(currentFilterConfig);
        console.log('[INV-FILTER] ☁️ Configuración cargada desde Supabase Pro:', currentFilterConfig);
      }
    } catch (err) {
      console.warn('[INV-FILTER] Aviso cargando configuración:', err);
    }
    return currentFilterConfig;
  }

  /**
   * Guarda la configuración de filtros en Supabase Pro y localmente
   */
  async function saveInventoryFilterConfig(newConfig) {
    const isFilterRuleUpdate = Boolean(newConfig && (
      'active' in newConfig || 'minPrice' in newConfig || 'maxPrice' in newConfig ||
      'minStock' in newConfig || 'maxStock' in newConfig || 'minTotalValue' in newConfig ||
      'sortByPrice' in newConfig || 'productLimit' in newConfig || 'deposits' in newConfig
    ));
    currentFilterConfig = {
      ...currentFilterConfig,
      ...newConfig,
      ...(isFilterRuleUpdate ? { filtersUpdatedAt: Date.now() } : {})
    };
    if (isFilterRuleUpdate) {
      lastLocalMutationTime = Date.now();
    }
    saveFilterConfigLocalBackup(currentFilterConfig);

    const proClient = getSupabaseProClient();
    if (!proClient) {
      return { success: true, cloudSaved: false, error: 'Cliente Supabase Pro no inicializado' };
    }

    let cloudSaved = false;
    let lastError = null;

    try {
      // Leer estado actual de Supabase Pro para no sobreescribir conteos (si es Admin) ni filtros (si es Inventario)
      let cloudRow = null;
      try {
        const { data } = await withTimeout(
          proClient.from('inventory_config').select('*').eq('id', 1).maybeSingle(),
          6000
        );
        if (data) cloudRow = data;
      } catch (readErr) {
        console.warn('[INV-FILTER] No se pudo pre-leer inventory_config de Supabase Pro:', readErr);
      }

      if (!isFilterRuleUpdate && !cloudRow) {
        return { success: true, cloudSaved: false, error: 'No se pudo verificar los filtros actuales en Supabase Pro antes de sincronizar conteos' };
      }

      const cloudSettings = (cloudRow && cloudRow.filter_settings && typeof cloudRow.filter_settings === 'object')
        ? cloudRow.filter_settings
        : {};

      let effectiveConfig;
      if (isFilterRuleUpdate) {
        // Admin actualiza reglas de filtro, preservando listas de conteo más recientes de la nube si existen
        effectiveConfig = {
          ...cloudSettings,
          ...currentFilterConfig,
          valeryProducts: currentFilterConfig.valeryProducts && Object.keys(currentFilterConfig.valeryProducts).length > 0
            ? currentFilterConfig.valeryProducts
            : (cloudSettings.valeryProducts || {}),
          readyProducts: currentFilterConfig.readyProducts && Object.keys(currentFilterConfig.readyProducts).length > 0
            ? currentFilterConfig.readyProducts
            : (cloudSettings.readyProducts || {}),
          sentProducts: currentFilterConfig.sentProducts && Object.keys(currentFilterConfig.sentProducts).length > 0
            ? currentFilterConfig.sentProducts
            : (cloudSettings.sentProducts || {})
        };
      } else {
        // Inventario sincroniza conteos (ready/valery/sent), preservando intactos los filtros de Admin en Supabase Pro
        effectiveConfig = {
          ...currentFilterConfig,
          ...cloudSettings,
          ...(cloudRow && typeof cloudRow.filter_active !== 'undefined' && cloudRow.filter_active !== null ? { active: Boolean(cloudRow.filter_active) } : {}),
          ...(cloudRow && typeof cloudRow.filter_min_price !== 'undefined' && cloudRow.filter_min_price !== null ? { minPrice: parseFloat(cloudRow.filter_min_price) || 0 } : {}),
          ...(cloudRow && typeof cloudRow.filter_max_price !== 'undefined' ? { maxPrice: cloudRow.filter_max_price ? parseFloat(cloudRow.filter_max_price) : null } : {}),
          ...(cloudRow && typeof cloudRow.filter_min_stock !== 'undefined' && cloudRow.filter_min_stock !== null ? { minStock: parseInt(cloudRow.filter_min_stock) || 0 } : {}),
          ...(cloudRow && typeof cloudRow.filter_max_stock !== 'undefined' ? { maxStock: cloudRow.filter_max_stock ? parseInt(cloudRow.filter_max_stock) : null } : {}),
          ...(cloudRow && typeof cloudRow.filter_min_total_value !== 'undefined' && cloudRow.filter_min_total_value !== null ? { minTotalValue: parseFloat(cloudRow.filter_min_total_value) || 0 } : {}),
          ...(cloudRow && cloudRow.filter_sort_by_price ? { sortByPrice: cloudRow.filter_sort_by_price } : {}),
          ...(cloudRow && typeof cloudRow.filter_product_limit !== 'undefined' && cloudRow.filter_product_limit !== null ? { productLimit: parseInt(cloudRow.filter_product_limit) || 0 } : {}),
          ...(cloudRow && Array.isArray(cloudRow.filter_deposits) ? { deposits: cloudRow.filter_deposits } : {}),
          valeryProducts: currentFilterConfig.valeryProducts,
          readyProducts: currentFilterConfig.readyProducts,
          sentProducts: currentFilterConfig.sentProducts
        };
        currentFilterConfig = { ...currentFilterConfig, ...effectiveConfig };
        saveFilterConfigLocalBackup(currentFilterConfig);
      }

      const nowIso = new Date().toISOString();
      const payload = {
        id: 1,
        filter_active: Boolean(effectiveConfig.active),
        filter_min_price: effectiveConfig.minPrice || 0,
        filter_max_price: effectiveConfig.maxPrice || null,
        filter_min_stock: effectiveConfig.minStock !== null && effectiveConfig.minStock !== undefined ? effectiveConfig.minStock : null,
        filter_max_stock: effectiveConfig.maxStock || null,
        filter_min_total_value: effectiveConfig.minTotalValue || 0,
        filter_sort_by_price: effectiveConfig.sortByPrice || 'none',
        filter_product_limit: effectiveConfig.productLimit || 0,
        filter_deposits: effectiveConfig.deposits,
        filter_settings: effectiveConfig,
        updated_at: nowIso
      };

      const { error } = await proClient
        .from('inventory_config')
        .upsert(payload, { onConflict: 'id' });

      if (!error) {
        cloudSaved = true;
        console.log('[INV-FILTER] ✅ Guardado en Supabase Pro');
      } else {
        lastError = error;
        console.warn('[INV-FILTER] Upsert completo en Supabase Pro falló, intentando columnas base:', error);
        const corePayload = {
          id: 1,
          filter_active: Boolean(effectiveConfig.active),
          filter_min_price: effectiveConfig.minPrice || 0,
          filter_max_price: effectiveConfig.maxPrice || null,
          filter_min_stock: effectiveConfig.minStock !== null && effectiveConfig.minStock !== undefined ? effectiveConfig.minStock : null,
          filter_max_stock: effectiveConfig.maxStock || null,
          filter_deposits: effectiveConfig.deposits,
          filter_settings: effectiveConfig,
          updated_at: nowIso
        };
        const { error: errCore } = await proClient
          .from('inventory_config')
          .upsert(corePayload, { onConflict: 'id' });
        if (!errCore) {
          cloudSaved = true;
        } else {
          lastError = errCore;
          const { error: err2 } = await proClient
            .from('inventory_config')
            .upsert({ id: 1, filter_settings: effectiveConfig, updated_at: nowIso }, { onConflict: 'id' });
          if (!err2) cloudSaved = true;
          else lastError = err2;
        }
      }
    } catch (err) {
      lastError = err;
    }

    if (cloudSaved) {
      console.log('[INV-FILTER] ✅ Configuración guardada y sincronizada en Supabase Pro con éxito');
      return { success: true, cloudSaved: true };
    } else {
      console.warn('[INV-FILTER] Error guardando en Supabase Pro:', lastError);
      return {
        success: true,
        cloudSaved: false,
        error: lastError ? (lastError.message || lastError.details || JSON.stringify(lastError)) : 'Error de permisos o tabla inexistente'
      };
    }
  }

  /**
   * Verifica si un producto cumple con los filtros activos fijados por Admin para el rol inventario
   */
  function isProductEligibleForInventory(product) {
    const stock = parseInt(product.stock || 0);
    const precioGMayor = parseFloat(product.precio_gmayor || 0);

    if (!currentFilterConfig.active) {
      return stock > 0;
    }

    // 1. Filtro por Stock / Cantidad
    if (currentFilterConfig.minStock !== null && stock < currentFilterConfig.minStock) {
      return false;
    }
    if (currentFilterConfig.maxStock !== null && stock > currentFilterConfig.maxStock) {
      return false;
    }

    // 2. Filtro por Precio GMayor
    if (currentFilterConfig.minPrice > 0 && precioGMayor < currentFilterConfig.minPrice) {
      return false;
    }
    if (currentFilterConfig.maxPrice > 0 && precioGMayor > currentFilterConfig.maxPrice) {
      return false;
    }

    // 3. [NUEVO] Filtro por Sumatoria de Cantidades por Precio (Valor Total de Inventario = stock * precio_gmayor)
    const minTotal = parseFloat(currentFilterConfig.minTotalValue || 0);
    if (minTotal > 0) {
      const totalValue = stock * precioGMayor;
      if (totalValue < minTotal) {
        return false;
      }
    }

    return true;
  }

  // ============================================================
  // GESTIÓN DE PRODUCTOS LISTOS, VALERY Y YA ENVIADOS (ROL INVENTARIO)
  // ============================================================

  function getStorageReadyKey(deposito) {
    const cleanDep = (deposito || 'unassigned').trim().toUpperCase().replace(/\s+/g, '_');
    return STORAGE_READY_PREFIX + cleanDep;
  }

  function getStorageValeryKey(deposito) {
    const cleanDep = (deposito || 'unassigned').trim().toUpperCase().replace(/\s+/g, '_');
    return STORAGE_VALERY_PREFIX + cleanDep;
  }

  function getStorageSentKey(deposito) {
    const cleanDep = (deposito || 'unassigned').trim().toUpperCase().replace(/\s+/g, '_');
    return STORAGE_SENT_PREFIX + cleanDep;
  }

  /**
   * Obtiene la lista ACUMULADA de productos Ya Enviados (pedidos confirmados) para un depósito.
   * Se acumula sesión a sesión — cada pedido enviado agrega sus ítems aquí.
   */
  function getSentProductsForDeposit(deposito) {
    const cleanDep = (deposito || 'unassigned').trim().toUpperCase();
    let localList = [];
    try {
      const key = getStorageSentKey(cleanDep);
      const data = localStorage.getItem(key);
      localList = data ? JSON.parse(data) : [];
    } catch (e) {
      localList = [];
    }
    const cloudList = (currentFilterConfig && currentFilterConfig.sentProducts && currentFilterConfig.sentProducts[cleanDep]) || [];
    const merged = mergeSentItems(localList, cloudList);

    if (!currentFilterConfig.sentProducts) currentFilterConfig.sentProducts = {};
    currentFilterConfig.sentProducts[cleanDep] = merged;
    return merged;
  }

  /**
   * Guarda (acumula) la lista de productos Ya Enviados para un depósito.
   * Nunca borra lo anterior; solo agrega los nuevos ítems de la sesión.
   */
  async function saveSentProductsForDeposit(deposito, newItems, syncCloud = true) {
    const cleanDep = (deposito || 'unassigned').trim().toUpperCase();
    lastLocalMutationTime = Date.now();
    const existing = getSentProductsForDeposit(cleanDep);
    const map = new Map();
    existing.forEach(it => {
      if (it && it.codigo) {
        const k = (it.codigo || '').trim().toUpperCase() + '_' + (it.folio || '');
        map.set(k, it);
      }
    });
    newItems.forEach(it => {
      if (it && it.codigo) {
        const k = (it.codigo || '').trim().toUpperCase() + '_' + (it.folio || '');
        map.set(k, it);
      }
    });
    const merged = Array.from(map.values());

    try {
      localStorage.setItem(getStorageSentKey(cleanDep), JSON.stringify(merged));
    } catch (e) {}

    if (!currentFilterConfig.sentProducts) currentFilterConfig.sentProducts = {};
    currentFilterConfig.sentProducts[cleanDep] = merged;

    if (syncCloud) {
      scheduleCloudSync(400);
    }
  }

  /**
   * Obtiene la lista de productos en modo "Pasar Cantidad Valery" para un depósito
   * Sincronizado globalmente entre dispositivos
   */
  function getValeryProductsForDeposit(deposito) {
    const cleanDep = (deposito || 'unassigned').trim().toUpperCase();
    let localList = [];
    try {
      const key = getStorageValeryKey(cleanDep);
      const data = localStorage.getItem(key);
      localList = data ? JSON.parse(data) : [];
    } catch (e) {
      localList = [];
    }

    const cloudList = (currentFilterConfig && currentFilterConfig.valeryProducts && currentFilterConfig.valeryProducts[cleanDep]) || [];
    const merged = mergeItemsByRecency(localList, cloudList);

    if (!currentFilterConfig.valeryProducts) currentFilterConfig.valeryProducts = {};
    currentFilterConfig.valeryProducts[cleanDep] = merged;
    return merged;
  }

  /**
   * Guarda la lista de productos valery para un depósito tanto local como en la nube global (0ms lag)
   */
  async function saveValeryProductsForDeposit(deposito, list, syncCloud = true) {
    const cleanDep = (deposito || 'unassigned').trim().toUpperCase();
    lastLocalMutationTime = Date.now();
    try {
      const key = getStorageValeryKey(cleanDep);
      localStorage.setItem(key, JSON.stringify(list));
    } catch (e) {
      console.error('[INV-VALERY] Error guardando productos valery local:', e);
    }

    if (!currentFilterConfig.valeryProducts) currentFilterConfig.valeryProducts = {};
    currentFilterConfig.valeryProducts[cleanDep] = list;

    if (window.renderDepartments) window.renderDepartments();
    updateInventoryHeaderCounters();

    // Sincronizar en la nube global en segundo plano sin congelar la interfaz
    if (syncCloud) {
      scheduleCloudSync(600);
    }
  }

  /**
   * Obtiene la lista de productos listos para un depósito en la jornada actual
   * Sincronizado globalmente entre dispositivos
   */
  function getReadyProductsForDeposit(deposito) {
    const cleanDep = (deposito || 'unassigned').trim().toUpperCase();
    let localList = [];
    try {
      const key = getStorageReadyKey(cleanDep);
      const data = localStorage.getItem(key);
      localList = data ? JSON.parse(data) : [];
    } catch (e) {
      localList = [];
    }

    const cloudList = (currentFilterConfig && currentFilterConfig.readyProducts && currentFilterConfig.readyProducts[cleanDep]) || [];
    const merged = mergeItemsByRecency(localList, cloudList);

    if (!currentFilterConfig.readyProducts) currentFilterConfig.readyProducts = {};
    currentFilterConfig.readyProducts[cleanDep] = merged;
    return merged;
  }

  /**
   * Guarda la lista de productos listos para un depósito tanto local como en la nube global (0ms lag)
   */
  async function saveReadyProductsForDeposit(deposito, list, syncCloud = true) {
    const cleanDep = (deposito || 'unassigned').trim().toUpperCase();
    lastLocalMutationTime = Date.now();
    try {
      const key = getStorageReadyKey(cleanDep);
      localStorage.setItem(key, JSON.stringify(list));
    } catch (e) {
      console.error('[INV-READY] Error guardando productos listos local:', e);
    }

    if (!currentFilterConfig.readyProducts) currentFilterConfig.readyProducts = {};
    currentFilterConfig.readyProducts[cleanDep] = list;

    if (window.renderDepartments) window.renderDepartments();
    updateInventoryHeaderCounters();

    // Sincronizar en la nube global en segundo plano sin congelar la interfaz
    if (syncCloud) {
      scheduleCloudSync(600);
    }
  }

  /**
   * Construye el Set de códigos elegibles del catálogo GLOBAL aplicando
   * orden y límite antes de filtrar por depósito.
   */
  function getGlobalEligibleCodes() {
    if (!window.allProducts || window.allProducts.length === 0) return null;

    const sortByPrice   = currentFilterConfig.sortByPrice   || 'none';
    const productLimit  = parseInt(currentFilterConfig.productLimit) || 0;

    // 1. Partir del catálogo completo con stock > 0 que pase los filtros de precio/stock/valor
    let globalPool = window.allProducts.filter(p => {
      if (parseInt(p.stock || 0) <= 0) return false;
      return isProductEligibleForInventory(p);
    });

    // 2. Ordenar globalmente por precio G.Mayor si está activo
    if (sortByPrice === 'desc') {
      globalPool.sort((a, b) => parseFloat(b.precio_gmayor || 0) - parseFloat(a.precio_gmayor || 0));
    } else if (sortByPrice === 'asc') {
      globalPool.sort((a, b) => parseFloat(a.precio_gmayor || 0) - parseFloat(b.precio_gmayor || 0));
    }

    // 3. Aplicar límite global (ej. los 200 más caros de TODO el catálogo)
    if (productLimit > 0 && globalPool.length > productLimit) {
      globalPool = globalPool.slice(0, productLimit);
    }

    // 4. Devolver un Set de códigos y el array ya ordenado para preservar el orden
    return {
      codes: new Set(globalPool.map(p => (p.codigo || '').trim().toUpperCase())),
      ordered: globalPool
    };
  }

  /**
   * Obtiene la lista calculada de pendientes de un depósito.
   * EXCLUYE permanentemente productos que ya tienen cantidad física colocada,
   * que estén en "Productos Listos" o en "Pasar Cantidad Valery".
   */
  function getPendingProductsForDeposit(deposito) {
    if (!window.allProducts || window.allProducts.length === 0) return [];
    const currentDep = (deposito || '').trim().toUpperCase();
    const readyList   = getReadyProductsForDeposit(currentDep);
    const readyCodes  = new Set(readyList.map(it => (it.codigo || '').trim().toUpperCase()));
    const valeryList  = getValeryProductsForDeposit(currentDep);
    const valeryCodes = new Set(valeryList.map(it => (it.codigo || '').trim().toUpperCase()));

    // Determina si un producto ya fue contado / listo / valery
    const isAlreadyCounted = (pCode) => {
      const clean = (pCode || '').trim().toUpperCase();
      if (readyCodes.has(clean) || valeryCodes.has(clean)) return true;
      if (window.inventoryDataMap) {
        const inv = window.inventoryDataMap.get(clean);
        if (inv && (parseInt(inv.cantidad_fisica || 0) > 0 || inv.pasar_valery)) return true;
      }
      return false;
    };

    const globalScope = getGlobalEligibleCodes();

    if (globalScope) {
      // --- Modo con límite/orden global ---
      return globalScope.ordered.filter(p => {
        const pCode  = (p.codigo || '').trim().toUpperCase();
        const invData = window.inventoryDataMap ? window.inventoryDataMap.get(pCode) : null;
        const itemDep = invData ? (invData.deposito || '').trim().toUpperCase() : null;

        if (currentDep === 'UNASSIGNED') {
          if (itemDep) return false;
        } else {
          if (itemDep !== currentDep) return false;
        }

        if (isAlreadyCounted(pCode)) return false;

        return true;
      });
    }

    // --- Modo sin límite/orden global ---
    return window.allProducts.filter(p => {
      const pCode   = (p.codigo || '').trim().toUpperCase();
      const invData = window.inventoryDataMap ? window.inventoryDataMap.get(pCode) : null;
      const itemDep = invData ? (invData.deposito || '').trim().toUpperCase() : null;
      const stock   = parseInt(p.stock || 0);

      if (stock <= 0) return false;

      if (currentDep === 'UNASSIGNED') {
        if (itemDep) return false;
      } else {
        if (itemDep !== currentDep) return false;
      }

      if (!isProductEligibleForInventory(p)) return false;

      if (isAlreadyCounted(pCode)) return false;

      return true;
    });
  }

  /**
   * Agrega o actualiza un producto como "Listo" en el depósito actual (0ms lag, optimista offline)
   */
  async function markProductAsReady(productCode, cantidadFisica, deposito) {
    const cleanCode = (productCode || '').trim().toUpperCase();
    const qty = parseInt(cantidadFisica) || 0;
    const currentDep = (deposito || getCurrentDeposit()).trim().toUpperCase();
    lastLocalMutationTime = Date.now();

    // 1. Si estaba en Valery, retirarlo de allí para evitar duplicados
    let valList = getValeryProductsForDeposit(currentDep);
    const inValIdx = valList.findIndex(it => (it.codigo || '').trim().toUpperCase() === cleanCode);
    if (inValIdx > -1) {
      valList.splice(inValIdx, 1);
      saveValeryProductsForDeposit(currentDep, valList, true);
    }

    // Buscar datos maestros del producto
    const product = (window.allProducts || []).find(p => (p.codigo || '').trim().toUpperCase() === cleanCode);
    const stockSistema = product ? parseInt(product.stock || 0) : 0;
    const precioGMayor = product ? parseFloat(product.precio_gmayor || 0) : 0;
    const descripcion = product ? (product.nombre || product.descripcion || cleanCode) : cleanCode;

    const list = getReadyProductsForDeposit(currentDep);
    const existingIndex = list.findIndex(item => (item.codigo || '').trim().toUpperCase() === cleanCode);

    const nowIso = new Date().toISOString();
    const readyItem = {
      codigo: cleanCode,
      descripcion: descripcion,
      deposito: currentDep,
      cantidad_fisica: qty,
      stock_sistema: stockSistema,
      diferencia: qty - stockSistema,
      precio_gmayor: precioGMayor,
      subtotal_gmayor: Math.round(qty * precioGMayor * 100) / 100,
      timestamp: nowIso,
      updated_at: nowIso,
      hora: new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }),
      modo: 'normal'
    };

    if (existingIndex > -1) {
      list[existingIndex] = readyItem;
    } else {
      list.push(readyItem);
    }

    // Guardar inmediatamente en localStorage y memoria
    saveReadyProductsForDeposit(currentDep, list, true);

    // Actualizar también mapa de inventario en memoria
    if (window.inventoryDataMap) {
      const itemData = window.inventoryDataMap.get(cleanCode) || { codigo: cleanCode, deposito: currentDep };
      itemData.cantidad_fisica = qty;
      itemData.deposito = currentDep;
      itemData.modo_conteo = 'normal';
      delete itemData.pasar_valery;
      window.inventoryDataMap.set(cleanCode, itemData);
    }

    // Actualizar base de datos en segundo plano sin congelar la app si no hay señal
    if (window.supabaseClient) {
      withTimeout(
        window.supabaseClient
          .from('inventory_products')
          .update({ cantidad_fisica: qty, deposito: currentDep })
          .eq('codigo', cleanCode),
        4000
      ).catch(() => {});
    }

    // Mostrar aviso flotante interactivo (Toast)
    showReadyToast(cleanCode, qty, currentDep, list.length);

    return readyItem;
  }

  /**
   * Agrega o actualiza un producto en el apartado especial "Pasar Cantidad Valery" (0ms lag, optimista offline)
   */
  async function markProductAsValery(productCode, cantidadFisica, deposito) {
    const cleanCode = (productCode || '').trim().toUpperCase();
    const currentDep = (deposito || getCurrentDeposit()).trim().toUpperCase();
    lastLocalMutationTime = Date.now();

    // 1. Si estaba en la lista de listos normales, retirarlo para evitar duplicados
    let readyList = getReadyProductsForDeposit(currentDep);
    const inReadyIdx = readyList.findIndex(it => (it.codigo || '').trim().toUpperCase() === cleanCode);
    if (inReadyIdx > -1) {
      readyList.splice(inReadyIdx, 1);
      saveReadyProductsForDeposit(currentDep, readyList, true);
    }

    // Buscar maestro del producto
    const product = (window.allProducts || []).find(p => (p.codigo || '').trim().toUpperCase() === cleanCode);
    const stockSistema = product ? parseInt(product.stock || 0) : 0;
    const precioGMayor = product ? parseFloat(product.precio_gmayor || 0) : 0;
    const descripcion = product ? (product.nombre || product.descripcion || cleanCode) : cleanCode;

    // Si el usuario no ingresó cantidad (mercancía nueva no se toca), toma automáticamente la existencia del sistema
    const qty = (cantidadFisica !== undefined && cantidadFisica !== null && !isNaN(parseInt(cantidadFisica)))
      ? parseInt(cantidadFisica)
      : stockSistema;

    const valeryList = getValeryProductsForDeposit(currentDep);
    const existingIndex = valeryList.findIndex(item => (item.codigo || '').trim().toUpperCase() === cleanCode);

    const nowIso = new Date().toISOString();
    const valeryItem = {
      codigo: cleanCode,
      descripcion: descripcion,
      deposito: currentDep,
      cantidad_fisica: qty,
      stock_sistema: stockSistema,
      diferencia: qty - stockSistema,
      precio_gmayor: precioGMayor,
      subtotal_gmayor: Math.round(qty * precioGMayor * 100) / 100,
      timestamp: nowIso,
      updated_at: nowIso,
      hora: new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }),
      modo: 'valery'
    };

    if (existingIndex > -1) {
      valeryList[existingIndex] = valeryItem;
    } else {
      valeryList.push(valeryItem);
    }

    // Guardar inmediatamente en localStorage y memoria
    saveValeryProductsForDeposit(currentDep, valeryList, true);

    // Actualizar mapa en memoria
    if (window.inventoryDataMap) {
      const itemData = window.inventoryDataMap.get(cleanCode) || { codigo: cleanCode, deposito: currentDep };
      itemData.cantidad_fisica = qty;
      itemData.deposito = currentDep;
      itemData.modo_conteo = 'valery';
      itemData.pasar_valery = true;
      window.inventoryDataMap.set(cleanCode, itemData);
    }

    // Guardar en Supabase en segundo plano sin congelar
    if (window.supabaseClient) {
      withTimeout(
        window.supabaseClient
          .from('inventory_products')
          .update({
            cantidad_fisica: qty,
            deposito: currentDep
          })
          .eq('codigo', cleanCode),
        4000
      ).catch(() => {});
    }

    // Mostrar aviso flotante interactivo
    showValeryToast(cleanCode, qty, currentDep, valeryList.length);

    return valeryItem;
  }

  function showReadyToast(code, qty, dep, totalReady) {
    let toast = document.getElementById('inventory-ready-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'inventory-ready-toast';
      toast.className = 'fixed bottom-6 left-1/2 -translate-x-1/2 z-50 transition-all duration-300 transform translate-y-20 opacity-0';
      document.body.appendChild(toast);
    }

    toast.innerHTML = `
      <div class="bg-gray-900/95 backdrop-blur text-white px-5 py-3.5 rounded-2xl shadow-2xl border border-emerald-500/40 flex items-center space-x-3 text-sm">
        <span class="text-xl">✅</span>
        <div>
          <p class="font-bold"><code class="font-mono text-emerald-400">${code}</code> añadido a Listos (${qty} pzs)</p>
          <p class="text-[11px] text-gray-300">Depósito ${dep} • ${totalReady} productos listos en total</p>
        </div>
        <button onclick="window.SonimaxInventoryConteo.switchToReadyTab('${dep}')" class="ml-2 px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs rounded-xl transition-all shadow">
          Ver Listos ➔
        </button>
      </div>
    `;

    toast.classList.remove('translate-y-20', 'opacity-0');
    toast.classList.add('translate-y-0', 'opacity-100');

    setTimeout(() => {
      if (toast) {
        toast.classList.add('translate-y-20', 'opacity-0');
        toast.classList.remove('translate-y-0', 'opacity-100');
      }
    }, 4000);
  }

  function showValeryToast(code, qty, dep, totalValery) {
    let toast = document.getElementById('inventory-valery-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'inventory-valery-toast';
      toast.className = 'fixed bottom-6 left-1/2 -translate-x-1/2 z-50 transition-all duration-300 transform translate-y-20 opacity-0';
      document.body.appendChild(toast);
    }

    toast.innerHTML = `
      <div class="bg-gray-900/95 backdrop-blur text-white px-5 py-3.5 rounded-2xl shadow-2xl border border-purple-500/50 flex items-center space-x-3 text-sm">
        <span class="text-xl">⚡</span>
        <div>
          <p class="font-bold"><code class="font-mono text-purple-300">${code}</code> añadido a <span class="text-purple-400 font-black">Pasar Cantidad Valery</span> (${qty} pzs)</p>
          <p class="text-[11px] text-gray-300">Depósito ${dep} • ${totalValery} productos en modo Valery</p>
        </div>
        <button onclick="window.SonimaxInventoryConteo.switchToValeryTab('${dep}')" class="ml-2 px-3 py-1.5 bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-500 hover:to-indigo-500 text-white font-bold text-xs rounded-xl transition-all shadow">
          Ver Valery ➔
        </button>
      </div>
    `;

    toast.classList.remove('translate-y-20', 'opacity-0');
    toast.classList.add('translate-y-0', 'opacity-100');

    setTimeout(() => {
      if (toast) {
        toast.classList.add('translate-y-20', 'opacity-0');
        toast.classList.remove('translate-y-0', 'opacity-100');
      }
    }, 4000);
  }

  /**
   * Devuelve un producto de "Listos" a "Pendientes"
   */
  async function unmarkProductReady(productCode, deposito) {
    const cleanCode = (productCode || '').trim().toUpperCase();
    const currentDep = (deposito || getCurrentDeposit()).trim().toUpperCase();
    let list = getReadyProductsForDeposit(currentDep);
    list = list.filter(item => (item.codigo || '').trim().toUpperCase() !== cleanCode);

    // 1. Limpiar en inventoryDataMap ANTES de guardar para que getPendingProducts lo vea de inmediato
    if (window.inventoryDataMap) {
      const itemData = window.inventoryDataMap.get(cleanCode);
      if (itemData) {
        itemData.cantidad_fisica = 0;
        itemData.modo_conteo = null;
        delete itemData.pasar_valery;
        window.inventoryDataMap.set(cleanCode, itemData);
      }
    }

    // 2. Guardar inmediatamente en localStorage y en memoria (0ms lag)
    try {
      localStorage.setItem(getStorageReadyKey(currentDep), JSON.stringify(list));
    } catch (e) {}
    if (!currentFilterConfig.readyProducts) currentFilterConfig.readyProducts = {};
    currentFilterConfig.readyProducts[currentDep] = list;
    updateInventoryHeaderCounters();

    // 3. Cambiar a tab pendientes y re-renderizar inmediatamente (Cero espera para el usuario)
    currentActiveTab = 'pending';
    renderInventoryViews();
    if (window.renderDepartments) window.renderDepartments();

    // 4. Sincronizar en Supabase en segundo plano sin congelar la app
    (async () => {
      try {
        await saveReadyProductsForDeposit(currentDep, list, true);
        const clients = getActiveSupabaseClients();
        const updates = clients.map(client =>
          client
            .from('inventory_products')
            .update({ cantidad_fisica: 0 })
            .eq('codigo', cleanCode)
        );
        await Promise.allSettled(updates);
      } catch (e) {
        console.warn('[INV-UNMARK-READY] Error sincronizando nube:', e);
      }
    })();
  }

  /**
   * Devuelve un producto de "Pasar Cantidad Valery" a "Pendientes"
   */
  async function unmarkProductValery(productCode, deposito) {
    const cleanCode = (productCode || '').trim().toUpperCase();
    const currentDep = (deposito || getCurrentDeposit()).trim().toUpperCase();
    let list = getValeryProductsForDeposit(currentDep);
    list = list.filter(item => (item.codigo || '').trim().toUpperCase() !== cleanCode);

    // 1. Limpiar en inventoryDataMap ANTES de guardar para que getPendingProducts lo vea de inmediato
    if (window.inventoryDataMap) {
      const itemData = window.inventoryDataMap.get(cleanCode);
      if (itemData) {
        itemData.cantidad_fisica = 0;
        itemData.modo_conteo = null;
        delete itemData.pasar_valery;
        window.inventoryDataMap.set(cleanCode, itemData);
      }
    }

    // 2. Guardar inmediatamente en localStorage y en memoria (0ms lag)
    try {
      localStorage.setItem(getStorageValeryKey(currentDep), JSON.stringify(list));
    } catch (e) {}
    if (!currentFilterConfig.valeryProducts) currentFilterConfig.valeryProducts = {};
    currentFilterConfig.valeryProducts[currentDep] = list;
    updateInventoryHeaderCounters();

    // 3. Cambiar a tab pendientes y re-renderizar inmediatamente (Cero espera para el usuario)
    currentActiveTab = 'pending';
    renderInventoryViews();
    if (window.renderDepartments) window.renderDepartments();

    // 4. Sincronizar en Supabase en segundo plano sin congelar la app
    (async () => {
      try {
        await saveValeryProductsForDeposit(currentDep, list, true);
        const clients = getActiveSupabaseClients();
        const updates = clients.map(client =>
          client
            .from('inventory_products')
            .update({ cantidad_fisica: 0 })
            .eq('codigo', cleanCode)
        );
        await Promise.allSettled(updates);
      } catch (e) {
        console.warn('[INV-UNMARK-VALERY] Error sincronizando nube:', e);
      }
    })();
  }

  /**
   * Traslada un producto de "Pasar Cantidad Valery" a "Listos Normal"
   */
  async function transferValeryToReady(productCode, deposito) {
    const cleanCode = (productCode || '').trim().toUpperCase();
    const currentDep = (deposito || getCurrentDeposit()).trim().toUpperCase();
    const valList = getValeryProductsForDeposit(currentDep);
    const item = valList.find(it => it.codigo === cleanCode);
    const qty = item ? item.cantidad_fisica : 0;
    await markProductAsReady(cleanCode, qty, currentDep);
    renderInventoryViews();
  }

  /**
   * Traslada un producto de "Listos Normal" a "Pasar Cantidad Valery"
   */
  async function transferReadyToValery(productCode, deposito) {
    const cleanCode = (productCode || '').trim().toUpperCase();
    const currentDep = (deposito || getCurrentDeposit()).trim().toUpperCase();
    const readyList = getReadyProductsForDeposit(currentDep);
    const item = readyList.find(it => it.codigo === cleanCode);
    const qty = item ? item.cantidad_fisica : 0;
    await markProductAsValery(cleanCode, qty, currentDep);
    renderInventoryViews();
  }

  /**
   * Vacía los productos listos de un depósito tras el envío de la jornada
   */
  function clearReadyProductsForDeposit(deposito) {
    const cleanDep = (deposito || 'unassigned').trim().toUpperCase();
    const key = getStorageReadyKey(cleanDep);
    localStorage.removeItem(key);
    if (!currentFilterConfig.readyProducts) currentFilterConfig.readyProducts = {};
    currentFilterConfig.readyProducts[cleanDep] = [];
    saveInventoryFilterConfig({ readyProducts: currentFilterConfig.readyProducts }).catch(() => {});
    if (window.renderDepartments) window.renderDepartments();
    updateInventoryHeaderCounters();
  }

  /**
   * Vacía los productos valery de un depósito tras el envío de la jornada
   */
  function clearValeryProductsForDeposit(deposito) {
    const cleanDep = (deposito || 'unassigned').trim().toUpperCase();
    const key = getStorageValeryKey(cleanDep);
    localStorage.removeItem(key);
    if (!currentFilterConfig.valeryProducts) currentFilterConfig.valeryProducts = {};
    currentFilterConfig.valeryProducts[cleanDep] = [];
    saveInventoryFilterConfig({ valeryProducts: currentFilterConfig.valeryProducts }).catch(() => {});
    if (window.renderDepartments) window.renderDepartments();
    updateInventoryHeaderCounters();
  }

  // ============================================================
  // ENVÍO FINAL DE JORNADA: GUARDAR COMO PEDIDO / SESIÓN
  // ============================================================

  /**
   * Envía las cantidades acumuladas del depósito (Listos Normal + Pasar Valery) y las guarda en la base de datos
   */
  async function submitInventorySession(deposito, notas = '') {
    const currentDep = (deposito || getCurrentDeposit()).trim().toUpperCase();
    const readyItems = getReadyProductsForDeposit(currentDep).map(it => ({ ...it, modo: 'normal' }));
    const valeryItems = getValeryProductsForDeposit(currentDep).map(it => ({ ...it, modo: 'valery' }));
    const allItems = [...readyItems, ...valeryItems];

    if (allItems.length === 0) {
      alert('⚠️ No hay productos en "Listos" ni en "Pasar Cantidad Valery" para enviar en este depósito.');
      return { success: false, message: 'Sin productos para enviar' };
    }

    const currentUser = window.currentUser || {};
    const userId = currentUser.id || currentUser.auth_id || 'inv_user';
    const userName = currentUser.name || 'Personal de Inventario';
    const userUsername = currentUser.username || currentUser.email || 'inventario';

    // Calcular totales combinados
    const totalItems = allItems.length;
    const totalReadyItems = readyItems.length;
    const totalValeryItems = valeryItems.length;
    const totalPiezas = allItems.reduce((acc, item) => acc + (parseInt(item.cantidad_fisica) || 0), 0);
    const totalValorGMayor = allItems.reduce((acc, item) => acc + (parseFloat(item.subtotal_gmayor) || 0), 0);
    const diferenciaTotal = allItems.reduce((acc, item) => acc + (parseInt(item.diferencia) || 0), 0);

    const now = new Date();
    const fecha = getLocalDateStr(now); // Fecha local real (YYYY-MM-DD)
    const hora = now.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const randomSuffix = Math.floor(1000 + Math.random() * 9000);
    const folio = 'INV-' + fecha.replace(/-/g, '') + '-' + currentDep.replace(/\s+/g, '_') + '-' + randomSuffix;

    const sessionData = {
      folio: folio,
      user_id: String(userId),
      user_name: userName,
      user_username: userUsername,
      deposito: currentDep,
      total_items: totalItems,
      total_piezas: totalPiezas,
      total_valor_gmayor: Math.round(totalValorGMayor * 100) / 100,
      diferencia_total: diferenciaTotal,
      items: allItems,
      notas: notas,
      estado: 'enviado',
      fecha: fecha,
      hora: hora,
      created_at: now.toISOString(),
      updated_at: now.toISOString()
    };

    // Guardar en respaldo local siempre
    saveSessionToLocalBackup(sessionData);

    // Solo incluir columnas que existen exactamente en la tabla de Supabase
    const supabasePayload = {
      folio: sessionData.folio,
      user_id: sessionData.user_id,
      user_name: sessionData.user_name,
      user_username: sessionData.user_username,
      deposito: sessionData.deposito,
      total_items: sessionData.total_items,
      total_piezas: sessionData.total_piezas,
      total_valor_gmayor: sessionData.total_valor_gmayor,
      diferencia_total: sessionData.diferencia_total,
      items: sessionData.items,
      notas: sessionData.notas,
      estado: sessionData.estado,
      fecha: sessionData.fecha,
      hora: sessionData.hora
    };

    let cloudSaved = false;
    const clients = getActiveSupabaseClients();

    // 1. Mover todos los items enviados al historial "Ya Enviados" LOCALMENTE de inmediato
    const sentItems = allItems.map(it => ({ ...it, folio: folio, fechaEnvio: now.toISOString() }));
    await saveSentProductsForDeposit(currentDep, sentItems, false);

    // 2. Limpiar listos y valery de ese depósito tras envío (quedan a salvo en "Ya Enviados")
    clearReadyProductsForDeposit(currentDep);
    clearValeryProductsForDeposit(currentDep);

    // 3. Cambiar de inmediato a la pestaña 'sent' y refrescar la pantalla sin depender de la red
    currentActiveTab = 'sent';
    renderInventoryViews();
    if (window.renderDepartments) window.renderDepartments();

    // 4. Guardar en Supabase en paralelo con timeout de 5s (si no hay WiFi, no se queda colgado)
    try {
      const insertPromises = clients.map(async (client) => {
        try {
          const { error } = await withTimeout(
            client.from('inventory_count_sessions').insert([supabasePayload]),
            5000
          );
          if (!error) {
            console.log('[INV-SESSION] ✅ Sesión guardada en Supabase con folio:', folio);
            return true;
          } else {
            console.warn('[INV-SESSION] Aviso insertando sesión:', error.message || error);
            return false;
          }
        } catch (err) {
          console.warn('[INV-SESSION] Conexión inestable al guardar sesión en nube:', err.message || err);
          return false;
        }
      });

      const insertResults = await Promise.allSettled(insertPromises);
      cloudSaved = insertResults.some(r => r.status === 'fulfilled' && r.value === true);
    } catch (netErr) {
      console.warn('[INV-SESSION] Error de red general, pedido resguardado en almacenamiento local:', netErr);
      cloudSaved = false;
    }

    // 5. Sincronizar listas en la nube en segundo plano (no bloquea al usuario)
    scheduleCloudSync(300);

    // 6. Sincronizar cantidades maestras en inventory_products en segundo plano
    (async () => {
      for (const client of clients) {
        try {
          const updates = allItems.map(item =>
            withTimeout(
              client
                .from('inventory_products')
                .update({
                  cantidad_fisica: item.cantidad_fisica,
                  deposito: currentDep
                })
                .eq('codigo', item.codigo),
              4000
            )
          );
          await Promise.allSettled(updates);
        } catch (syncErr) {
          console.warn('[INV-SESSION] Advertencia sincronizando cantidades maestras:', syncErr);
        }
      }
    })();

    return {
      success: true,
      folio: folio,
      cloudSaved: cloudSaved,
      sessionData: sessionData
    };
  }

  function getLocalSessionsBackup() {
    try {
      const data = localStorage.getItem(STORAGE_SESSIONS_BACKUP);
      return data ? JSON.parse(data) : [];
    } catch (e) {
      return [];
    }
  }

  function saveSessionToLocalBackup(sessionData) {
    const list = getLocalSessionsBackup();
    list.unshift(sessionData);
    if (list.length > 200) list.pop();
    localStorage.setItem(STORAGE_SESSIONS_BACKUP, JSON.stringify(list));
  }

  // ============================================================
  // UI: MODAL DE CONFIGURACIÓN DE FILTROS PARA ADMIN
  // ============================================================

  async function showInventoryFilterModal() {
    const existingModal = document.getElementById('inventory-filter-modal');
    if (existingModal) existingModal.remove();

    try {
      await withTimeout(loadInventoryFilterConfig(), 6000);
    } catch (e) {}

    const config = { ...currentFilterConfig };
    const allDeposits = ['A', 'B', 'C', 'D', 'E', 'PLANTA BAJA', 'PISO VENTA'];

    function calculateMatchingCount(testConfig) {
      if (!window.allProducts || window.allProducts.length === 0) return { filtered: 0, afterLimit: 0 };
      // 1. Filtrar por criterios de precio/stock/valor
      let pool = window.allProducts.filter(p => {
        const precioG = parseFloat(p.precio_gmayor || 0);
        const stock   = parseInt(p.stock || 0);
        if (stock <= 0) return false;
        if (testConfig.minPrice > 0 && precioG < testConfig.minPrice) return false;
        if (testConfig.maxPrice > 0 && precioG > testConfig.maxPrice) return false;
        if (testConfig.minStock !== null && stock < testConfig.minStock) return false;
        if (testConfig.maxStock !== null && stock > testConfig.maxStock) return false;
        if (testConfig.minTotalValue > 0 && (stock * precioG) < testConfig.minTotalValue) return false;
        return true;
      });
      const filtered = pool.length;
      // 2. Ordenar globalmente (para que el límite tome los más caros)
      const sort = testConfig.sortByPrice || 'none';
      if (sort === 'desc') pool.sort((a, b) => parseFloat(b.precio_gmayor || 0) - parseFloat(a.precio_gmayor || 0));
      else if (sort === 'asc') pool.sort((a, b) => parseFloat(a.precio_gmayor || 0) - parseFloat(b.precio_gmayor || 0));
      // 3. Aplicar límite global
      const lim = parseInt(testConfig.productLimit) || 0;
      const afterLimit = lim > 0 ? Math.min(pool.length, lim) : pool.length;
      return { filtered, afterLimit };
    }

    const initialMatch = calculateMatchingCount(config);

    const modal = document.createElement('div');
    modal.id = 'inventory-filter-modal';
    modal.className = 'fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50 p-4';
    modal.innerHTML = `
      <div class="bg-white dark:bg-gray-800 rounded-3xl max-w-xl w-full shadow-2xl overflow-hidden animate-fade-in border border-gray-100 dark:border-gray-700">
        <!-- Encabezado con gradiente llamativo -->
        <div class="bg-gradient-to-r from-indigo-600 via-blue-600 to-indigo-700 p-6 text-white flex justify-between items-center">
          <div class="flex items-center space-x-3">
            <div class="w-10 h-10 rounded-xl bg-white/20 flex items-center justify-center text-xl shadow-inner">
              ⚙️
            </div>
            <div>
              <h2 class="text-xl font-black">Filtros para Rol Inventario</h2>
              <p class="text-xs text-blue-100">Controla qué productos saldrán en la jornada de conteo</p>
            </div>
          </div>
          <button class="modal-close-btn text-white/80 hover:text-white hover:bg-white/20 rounded-xl p-2 transition-colors">✕</button>
        </div>

        <div class="p-6 space-y-6 max-h-[75vh] overflow-y-auto">
          <!-- Switch Principal: Activar / Desactivar Filtro -->
          <div class="bg-indigo-50 dark:bg-indigo-900/30 border border-indigo-200 dark:border-indigo-800 p-4 rounded-2xl flex items-center justify-between">
            <div>
              <p class="font-bold text-gray-800 dark:text-white text-sm">Filtro Restrictivo de Conteo</p>
              <p class="text-xs text-gray-500 dark:text-gray-300">Si está activo, Inventario solo verá productos que cumplan estos criterios.</p>
            </div>
            <label class="relative inline-flex items-center cursor-pointer">
              <input type="checkbox" id="inv-filter-active-toggle" class="sr-only peer" ${config.active ? 'checked' : ''}>
              <div class="w-12 h-6 bg-gray-300 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-indigo-600"></div>
            </label>
          </div>

          <!-- Filtro por Precio GMayor -->
          <div class="space-y-3">
            <div class="flex items-center justify-between">
              <label class="font-bold text-sm text-gray-700 dark:text-gray-200 flex items-center gap-2">
                <span>💰</span> Precio Mínimo Unitario (G.Mayor):
              </label>
              <span class="text-xs text-indigo-600 dark:text-indigo-400 font-semibold">Productos más caros</span>
            </div>
            <div class="relative">
              <span class="absolute left-4 top-1/2 -translate-y-1/2 text-gray-400 font-bold text-lg">$</span>
              <input type="number" id="inv-filter-min-price" min="0" step="1" 
                value="${config.minPrice || 0}" 
                placeholder="Ej. 50"
                class="w-full pl-9 pr-4 py-3 bg-gray-50 dark:bg-gray-700 border-2 border-gray-200 dark:border-gray-600 rounded-xl font-bold text-gray-800 dark:text-white outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 text-lg transition-all">
            </div>
            <p class="text-[11px] text-gray-500 dark:text-gray-400">
              Ejemplo: Si colocas <strong>$50.00</strong>, todos los productos de $50 hacia arriba saldrán al rol de inventario y los económicos quedarán ocultos.
            </p>
          </div>

          <!-- [NUEVO] Filtro por Sumatoria / Valor Total del Producto (Stock x Precio GMayor) -->
          <div class="space-y-3 bg-gradient-to-r from-blue-50 to-indigo-50 dark:from-gray-700/60 dark:to-gray-700/30 p-4 rounded-2xl border border-blue-200 dark:border-gray-600">
            <div class="flex items-center justify-between">
              <label class="font-black text-sm text-gray-800 dark:text-gray-100 flex items-center gap-2">
                <span>💎</span> Valor Total Mínimo en Inventario (Stock × Precio G.Mayor):
              </label>
              <span class="text-xs text-blue-600 dark:text-blue-400 font-bold">Sumatoria total</span>
            </div>
            <div class="relative">
              <span class="absolute left-4 top-1/2 -translate-y-1/2 text-gray-400 font-bold text-lg">$</span>
              <input type="number" id="inv-filter-min-total-value" min="0" step="10" 
                value="${config.minTotalValue || 0}" 
                placeholder="Ej. 700"
                class="w-full pl-9 pr-4 py-3 bg-white dark:bg-gray-700 border-2 border-blue-300 dark:border-gray-500 rounded-xl font-black text-gray-800 dark:text-white outline-none focus:border-indigo-600 focus:ring-2 focus:ring-indigo-500/20 text-lg transition-all">
            </div>
            <p class="text-[11px] text-gray-600 dark:text-gray-300">
              <strong>Ejemplo:</strong> Si colocas <strong>$700</strong>, solo saldrán productos cuyo valor total acumulado (existencia actual × precio G.Mayor) sea igual o mayor a $700. Los de menor valor quedarán ocultos.
            </p>
          </div>

          <!-- Filtro por Cantidad / Existencia (Stock) -->
          <div class="space-y-3">
            <label class="font-bold text-sm text-gray-700 dark:text-gray-200 flex items-center gap-2">
              <span>📦</span> Filtro por Cantidad (Stock en Sistema):
            </label>
            <div class="grid grid-cols-2 gap-3">
              <div>
                <label class="text-xs font-semibold text-gray-500 mb-1 block">Stock Mínimo:</label>
                <input type="number" id="inv-filter-min-stock" min="0" step="1" 
                  value="${config.minStock !== null ? config.minStock : 1}" 
                  class="w-full px-3 py-2.5 bg-gray-50 dark:bg-gray-700 border-2 border-gray-200 dark:border-gray-600 rounded-xl font-bold text-gray-800 dark:text-white outline-none focus:border-indigo-500 text-sm">
              </div>
              <div>
                <label class="text-xs font-semibold text-gray-500 mb-1 block">Stock Máximo (Opcional):</label>
                <input type="number" id="inv-filter-max-stock" min="0" step="1" 
                  value="${config.maxStock !== null ? config.maxStock : ''}" 
                  placeholder="Sin límite"
                  class="w-full px-3 py-2.5 bg-gray-50 dark:bg-gray-700 border-2 border-gray-200 dark:border-gray-600 rounded-xl font-bold text-gray-800 dark:text-white outline-none focus:border-indigo-500 text-sm">
              </div>
            </div>
            <p class="text-[11px] text-gray-500 dark:text-gray-400">
              Coloca <strong>1</strong> en Stock Mínimo para ocultar automáticamente productos con stock 0 (agotados).
            </p>
          </div>

          <!-- Filtro por Depósitos Asignados -->
          <div class="space-y-3">
            <div class="flex items-center justify-between">
              <label class="font-bold text-sm text-gray-700 dark:text-gray-200 flex items-center gap-2">
                <span>🏢</span> Depósitos Habilitados para Conteo:
              </label>
              <button type="button" id="select-all-deposits-btn" class="text-xs text-indigo-600 dark:text-indigo-400 font-bold hover:underline">
                Seleccionar Todos
              </button>
            </div>
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-2" id="filter-deposits-checkboxes">
              ${allDeposits.map(d => `
                <label class="flex items-center space-x-2 p-2 bg-gray-50 dark:bg-gray-700 rounded-xl border border-gray-200 dark:border-gray-600 cursor-pointer hover:bg-indigo-50/50 transition-colors">
                  <input type="checkbox" value="${d}" class="deposit-checkbox rounded text-indigo-600 focus:ring-indigo-500" ${config.deposits.includes(d) ? 'checked' : ''}>
                  <span class="text-xs font-bold text-gray-700 dark:text-gray-200 truncate">${d}</span>
                </label>
              `).join('')}
            </div>
          </div>

          <!-- [NUEVO] Ordenar por Precio -->
          <div class="space-y-3 bg-gradient-to-r from-violet-50 to-purple-50 dark:from-gray-700/60 dark:to-gray-700/30 p-4 rounded-2xl border border-violet-200 dark:border-gray-600">
            <div class="flex items-center justify-between">
              <label class="font-black text-sm text-gray-800 dark:text-gray-100 flex items-center gap-2">
                <span>↕️</span> Ordenar por Precio G.Mayor:
              </label>
              <span class="text-xs text-violet-600 dark:text-violet-400 font-bold">Orden de aparición</span>
            </div>
            <div class="grid grid-cols-3 gap-2" id="sort-price-options">
              <label class="flex flex-col items-center gap-1 p-3 bg-white dark:bg-gray-700 rounded-xl border-2 cursor-pointer transition-all ${(config.sortByPrice || 'none') === 'none' ? 'border-violet-500 bg-violet-50 dark:bg-violet-900/30' : 'border-gray-200 dark:border-gray-600 hover:border-violet-300'}">
                <input type="radio" name="inv-sort-price" value="none" class="sr-only" ${(config.sortByPrice || 'none') === 'none' ? 'checked' : ''}>
                <span class="text-xl">🔀</span>
                <span class="text-xs font-bold text-gray-700 dark:text-gray-200 text-center">Sin orden</span>
              </label>
              <label class="flex flex-col items-center gap-1 p-3 bg-white dark:bg-gray-700 rounded-xl border-2 cursor-pointer transition-all ${(config.sortByPrice || 'none') === 'desc' ? 'border-violet-500 bg-violet-50 dark:bg-violet-900/30' : 'border-gray-200 dark:border-gray-600 hover:border-violet-300'}">
                <input type="radio" name="inv-sort-price" value="desc" class="sr-only" ${(config.sortByPrice || 'none') === 'desc' ? 'checked' : ''}>
                <span class="text-xl">⬆️</span>
                <span class="text-xs font-bold text-gray-700 dark:text-gray-200 text-center">Mayor a Menor</span>
              </label>
              <label class="flex flex-col items-center gap-1 p-3 bg-white dark:bg-gray-700 rounded-xl border-2 cursor-pointer transition-all ${(config.sortByPrice || 'none') === 'asc' ? 'border-violet-500 bg-violet-50 dark:bg-violet-900/30' : 'border-gray-200 dark:border-gray-600 hover:border-violet-300'}">
                <input type="radio" name="inv-sort-price" value="asc" class="sr-only" ${(config.sortByPrice || 'none') === 'asc' ? 'checked' : ''}>
                <span class="text-xl">⬇️</span>
                <span class="text-xs font-bold text-gray-700 dark:text-gray-200 text-center">Menor a Mayor</span>
              </label>
            </div>
            <p class="text-[11px] text-gray-600 dark:text-gray-300">
              <strong>Ejemplo:</strong> Selecciona <strong>Mayor a Menor</strong> para que el rol inventario vea primero los productos más costosos.
            </p>
          </div>

          <!-- [NUEVO] Límite de Productos a Mostrar -->
          <div class="space-y-3 bg-gradient-to-r from-orange-50 to-amber-50 dark:from-gray-700/60 dark:to-gray-700/30 p-4 rounded-2xl border border-orange-200 dark:border-gray-600">
            <div class="flex items-center justify-between">
              <label class="font-black text-sm text-gray-800 dark:text-gray-100 flex items-center gap-2">
                <span>🔢</span> Límite de Productos Visibles:
              </label>
              <span class="text-xs text-orange-600 dark:text-orange-400 font-bold">Primeros N productos</span>
            </div>
            <div class="relative">
              <span class="absolute left-4 top-1/2 -translate-y-1/2 text-gray-400 font-bold">#</span>
              <input type="number" id="inv-filter-product-limit" min="0" step="10" 
                value="${config.productLimit || 0}" 
                placeholder="0 = Sin límite" 
                class="w-full pl-9 pr-4 py-3 bg-white dark:bg-gray-700 border-2 border-orange-300 dark:border-gray-500 rounded-xl font-black text-gray-800 dark:text-white outline-none focus:border-orange-500 focus:ring-2 focus:ring-orange-500/20 text-lg transition-all">
            </div>
            <p class="text-[11px] text-gray-600 dark:text-gray-300">
              <strong>Ejemplo:</strong> Si colocas <strong>200</strong>, el inventario solo verá los primeros 200 productos (según el orden seleccionado arriba). Coloca <strong>0</strong> para no limitar.
            </p>
          </div>

          <!-- Medidor en tiempo real de productos coincidentes -->
          <div class="p-4 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-2xl flex items-center justify-between">
            <div class="flex items-center space-x-3">
              <div class="w-8 h-8 rounded-lg bg-emerald-500 text-white flex items-center justify-center font-bold">✓</div>
              <div>
                <p class="text-xs text-emerald-800 dark:text-emerald-300 font-medium">Coincidencia en Catálogo:</p>
                <p class="text-base font-black text-emerald-900 dark:text-emerald-200" id="inv-filter-match-count">${initialMatch.afterLimit} productos</p>
              </div>
            </div>
            <span class="text-xs font-bold px-2.5 py-1 bg-emerald-200 text-emerald-800 dark:bg-emerald-800 dark:text-emerald-100 rounded-lg">En catálogo activo</span>
          </div>
        </div>

        <!-- Botones de Acción -->
        <div class="p-6 bg-gray-50 dark:bg-gray-900 border-t border-gray-100 dark:border-gray-700 flex flex-col sm:flex-row gap-3">
          <button id="save-inv-filter-btn" class="flex-1 py-3.5 bg-gradient-to-r from-indigo-600 to-blue-600 hover:from-indigo-700 hover:to-blue-700 text-white font-bold rounded-2xl transition-all shadow-lg shadow-indigo-500/25 flex items-center justify-center space-x-2">
            <span>💾</span>
            <span>Guardar y Sincronizar Filtros</span>
          </button>
          <button class="modal-close-btn px-6 py-3.5 bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-200 font-bold rounded-2xl hover:bg-gray-300 transition-colors">
            Cancelar
          </button>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    modal.querySelectorAll('.modal-close-btn').forEach(btn => {
      btn.addEventListener('click', () => modal.remove());
    });

    const activeToggle = modal.querySelector('#inv-filter-active-toggle');
    const minPriceInput = modal.querySelector('#inv-filter-min-price');
    const minStockInput = modal.querySelector('#inv-filter-min-stock');
    const maxStockInput = modal.querySelector('#inv-filter-max-stock');
    const minTotalValueInput = modal.querySelector('#inv-filter-min-total-value');
    const matchCountSpan = modal.querySelector('#inv-filter-match-count');
    const depositCheckboxes = modal.querySelectorAll('.deposit-checkbox');
    const selectAllBtn = modal.querySelector('#select-all-deposits-btn');
    const productLimitInput = modal.querySelector('#inv-filter-product-limit');
    const sortPriceRadios = modal.querySelectorAll('input[name="inv-sort-price"]');

    // Interactividad de las tarjetas de orden de precio
    const sortLabels = modal.querySelectorAll('#sort-price-options label');
    sortPriceRadios.forEach(radio => {
      radio.addEventListener('change', () => {
        sortLabels.forEach(lbl => {
          lbl.classList.remove('border-violet-500', 'bg-violet-50', 'dark:bg-violet-900/30');
          lbl.classList.add('border-gray-200', 'dark:border-gray-600');
        });
        const checkedRadio = modal.querySelector('input[name="inv-sort-price"]:checked');
        if (checkedRadio) {
          checkedRadio.closest('label').classList.add('border-violet-500', 'bg-violet-50', 'dark:bg-violet-900/30');
          checkedRadio.closest('label').classList.remove('border-gray-200', 'dark:border-gray-600');
        }
      });
    });

    function updateMatchMeter() {
      const testConfig = {
        minPrice:      parseFloat(minPriceInput.value) || 0,
        maxPrice:      null,
        minStock:      minStockInput.value !== '' ? parseInt(minStockInput.value) : null,
        maxStock:      maxStockInput.value !== '' ? parseInt(maxStockInput.value) : null,
        minTotalValue: parseFloat(minTotalValueInput.value) || 0,
        sortByPrice:   (modal.querySelector('input[name="inv-sort-price"]:checked') || {}).value || 'none',
        productLimit:  parseInt(productLimitInput.value) || 0
      };
      const result = calculateMatchingCount(testConfig);
      if (result.afterLimit !== result.filtered) {
        matchCountSpan.innerHTML = `${result.afterLimit} productos <span class="text-xs font-normal text-emerald-700">(de ${result.filtered} que cumplen filtros)</span>`;
      } else {
        matchCountSpan.textContent = `${result.afterLimit} productos`;
      }
    }

    minPriceInput.addEventListener('input', updateMatchMeter);
    minStockInput.addEventListener('input', updateMatchMeter);
    maxStockInput.addEventListener('input', updateMatchMeter);
    minTotalValueInput.addEventListener('input', updateMatchMeter);
    productLimitInput.addEventListener('input', updateMatchMeter);
    sortPriceRadios.forEach(r => r.addEventListener('change', updateMatchMeter));

    selectAllBtn.addEventListener('click', () => {
      const allChecked = Array.from(depositCheckboxes).every(cb => cb.checked);
      depositCheckboxes.forEach(cb => cb.checked = !allChecked);
      selectAllBtn.textContent = allChecked ? 'Seleccionar Todos' : 'Deseleccionar Todos';
    });

    modal.querySelector('#save-inv-filter-btn').addEventListener('click', async () => {
      const saveBtn = modal.querySelector('#save-inv-filter-btn');
      saveBtn.disabled = true;
      saveBtn.innerHTML = '<span class="loading-spinner"></span> Guardando en Supabase...';

      const selectedDeposits = Array.from(depositCheckboxes)
        .filter(cb => cb.checked)
        .map(cb => cb.value);

      const selectedSort = (modal.querySelector('input[name="inv-sort-price"]:checked') || {}).value || 'none';
      const productLimit = parseInt(productLimitInput.value) || 0;

      const newConfig = {
        active: activeToggle.checked,
        minPrice: parseFloat(minPriceInput.value) || 0,
        maxPrice: null,
        minStock: minStockInput.value !== '' ? parseInt(minStockInput.value) : 1,
        maxStock: maxStockInput.value !== '' ? parseInt(maxStockInput.value) : null,
        minTotalValue: parseFloat(minTotalValueInput.value) || 0,
        sortByPrice: selectedSort,
        productLimit: productLimit,
        deposits: selectedDeposits.length > 0 ? selectedDeposits : allDeposits
      };

      const result = await saveInventoryFilterConfig(newConfig);

      if (result.success) {
        const sortLabels = { none: 'Sin orden', desc: '⬆️ Mayor a Menor', asc: '⬇️ Menor a Mayor' };
        let msg = `✅ Configuración guardada exitosamente.\n\n` +
          `• Filtro Restrictivo: ${newConfig.active ? 'ACTIVADO' : 'DESACTIVADO'}\n` +
          `• Precio G.Mayor Mínimo: $${newConfig.minPrice}\n` +
          `• Valor Total Mínimo (Cant × Precio): $${newConfig.minTotalValue}\n` +
          `• Stock Mínimo: ${newConfig.minStock}\n` +
          `• Ordenar por Precio: ${sortLabels[newConfig.sortByPrice] || 'Sin orden'}\n` +
          `• Límite de Productos: ${newConfig.productLimit > 0 ? `${newConfig.productLimit} productos` : 'Sin límite'}\n` +
          `• Depósitos: ${newConfig.deposits.join(', ')}`;
        
        if (result.cloudSaved) {
          msg += `\n\n☁️ Sincronizado en Supabase: Todos los dispositivos recibirán estos filtros.`;
        } else {
          msg += `\n\n⚠️ Guardado en este equipo. (Nota: Para sincronizar entre todos los dispositivos, asegúrate de ejecutar el script SQL en Supabase).`;
        }
        alert(msg);
        modal.remove();

        if (window.renderDepartments) window.renderDepartments();
        if (window.currentDepartment && String(window.currentDepartment).startsWith('inv_')) {
          renderInventoryViews();
          updateInventoryHeaderCounters();
        } else if (window.filterByDepartment && window.currentDepartment) {
          window.filterByDepartment(window.currentDepartment);
        }
      } else {
        alert('⚠️ Aviso: ' + (result.error || 'No se pudo guardar'));
        modal.remove();
        if (window.renderDepartments) window.renderDepartments();
      }
    });
  }

  // ============================================================
  // UI: BARRA FLOTANTE FIJA DE ACCESO RÁPIDO A LISTOS / ENVIAR
  // ============================================================
  function renderInventoryFloatingBar(currentDep, readyCount, totalPiezas) {
    if (window.currentUserRole !== 'inventario') {
      const existing = document.getElementById('inventory-floating-bottom-bar');
      if (existing) existing.remove();
      return;
    }

    let bar = document.getElementById('inventory-floating-bottom-bar');
    if (readyCount === 0 || currentDep === 'UNASSIGNED') {
      if (bar) bar.remove();
      return;
    }

    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'inventory-floating-bottom-bar';
      bar.className = 'fixed bottom-4 left-4 right-4 max-w-xl mx-auto z-40';
      document.body.appendChild(bar);
    }

    const isReadyView = currentActiveTab === 'ready';

    bar.innerHTML = `
      <div class="bg-gray-900/95 backdrop-blur-md text-white px-4 py-3 sm:px-5 sm:py-3.5 rounded-2xl shadow-2xl border border-emerald-500/60 flex flex-wrap items-center justify-between gap-3 animate-fade-in">
        <div class="flex items-center space-x-3">
          <div class="w-10 h-10 rounded-xl bg-emerald-500 text-white flex items-center justify-center text-xl font-black shadow-inner">
            ${isReadyView ? '📋' : '✅'}
          </div>
          <div>
            <p class="font-black text-xs sm:text-sm">
              Depósito ${currentDep}: <span class="text-emerald-400 font-mono">${readyCount} ${readyCount === 1 ? 'producto listo' : 'productos listos'}</span>
            </p>
            <p class="text-[11px] text-gray-300">${totalPiezas} piezas contadas en total</p>
          </div>
        </div>

        <div class="flex items-center gap-2">
          ${!isReadyView ? `
            <button onclick="window.SonimaxInventoryConteo.switchToReadyTab('${currentDep}')" class="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-xs rounded-xl shadow transition-all flex items-center space-x-1.5">
              <span>👀</span>
              <span>Ver Listos (${readyCount})</span>
            </button>
          ` : `
            <button onclick="window.SonimaxInventoryConteo.switchToPendingTab('${currentDep}')" class="px-3.5 py-2 bg-blue-600 hover:bg-blue-500 text-white font-extrabold text-xs rounded-xl shadow transition-all flex items-center space-x-1.5">
              <span>📋</span>
              <span>Volver a Pendientes</span>
            </button>
          `}
          <button onclick="window.SonimaxInventoryConteo.openSubmitModal('${currentDep}')" class="px-4 py-2 bg-gradient-to-r from-teal-500 to-emerald-600 hover:from-teal-600 hover:to-emerald-700 text-white font-black text-xs rounded-xl shadow-lg shadow-emerald-500/30 transition-all flex items-center space-x-1.5">
            <span>📤</span>
            <span>Enviar del Día</span>
          </button>
        </div>
      </div>
    `;
  }

  // ============================================================
  // UI: BANNER Y CONTROL DE CONTEO EN CATÁLOGO (ROL INVENTARIO)
  // ============================================================

  /**
   * Inyecta o actualiza la barra de control de conteo de inventario arriba del grid de productos
   */
  function updateInventoryHeaderCounters() {
    if (window.currentUserRole !== 'inventario') return;

    let headerBar = document.getElementById('inventory-counting-control-bar');
    const mainGrid = document.getElementById('products-grid');
    if (!mainGrid) return;

    const currentDep = getCurrentDeposit();
    const isUnassigned = currentDep === 'UNASSIGNED';

    const readyProducts = getReadyProductsForDeposit(currentDep);
    const readyCount = readyProducts.length;
    const readyPiezas = readyProducts.reduce((acc, it) => acc + (parseInt(it.cantidad_fisica) || 0), 0);

    const valeryProducts = getValeryProductsForDeposit(currentDep);
    const valeryCount = valeryProducts.length;
    const valeryPiezas = valeryProducts.reduce((acc, it) => acc + (parseInt(it.cantidad_fisica) || 0), 0);

    const totalPiezas = readyPiezas + valeryPiezas;
    const totalCounted = readyCount + valeryCount;

    // Calcular cuántos enviados hay en total este depósito
    const sentProducts = getSentProductsForDeposit(currentDep);
    const sentCount = sentProducts.length;

    // Calcular cuántos pendientes hay
    const pendingList = getPendingProductsForDeposit(currentDep);
    const pendingCount = pendingList.length;
    const totalDeposit = pendingCount + totalCounted;
    const percent = totalDeposit > 0 ? Math.round((totalCounted / totalDeposit) * 100) : 0;

    // Actualizar barra flotante inferior fija
    renderInventoryFloatingBar(currentDep, totalCounted, totalPiezas);

    if (!headerBar) {
      headerBar = document.createElement('div');
      headerBar.id = 'inventory-counting-control-bar';
      headerBar.className = 'container mx-auto px-4 mb-4';
      mainGrid.parentElement.insertBefore(headerBar, mainGrid);
    }

    if (isUnassigned) {
      headerBar.innerHTML = `
        <div class="bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-800 rounded-2xl p-4 flex flex-col sm:flex-row justify-between items-center gap-3">
          <div class="flex items-center space-x-3 text-center sm:text-left">
            <span class="text-2xl">⚠️</span>
            <div>
              <h4 class="font-bold text-amber-900 dark:text-amber-200 text-sm">Productos por Asignar a Depósito</h4>
              <p class="text-xs text-amber-700 dark:text-amber-400">Asigna estos productos a un depósito para poder iniciar su conteo.</p>
            </div>
          </div>
          <span class="text-xs font-bold px-3 py-1.5 bg-amber-200 dark:bg-amber-800 text-amber-900 dark:text-amber-100 rounded-xl">${pendingCount} pendientes</span>
        </div>
      `;
      return;
    }

    let filterDescParts = [];
    if (currentFilterConfig.active) {
      if (currentFilterConfig.minPrice > 0) filterDescParts.push(`G.Mayor ≥ $${currentFilterConfig.minPrice}`);
      if (currentFilterConfig.minTotalValue > 0) filterDescParts.push(`Valor Tot ≥ $${currentFilterConfig.minTotalValue}`);
      if (currentFilterConfig.minStock !== null) filterDescParts.push(`Stock ≥ ${currentFilterConfig.minStock}`);
    }
    if (currentFilterConfig.sortByPrice === 'desc') filterDescParts.push(`Precio ↑ Mayor→Menor`);
    if (currentFilterConfig.sortByPrice === 'asc') filterDescParts.push(`Precio ↓ Menor→Mayor`);
    if (currentFilterConfig.productLimit > 0) filterDescParts.push(`Límite: ${currentFilterConfig.productLimit} productos`);
    const filterInfo = filterDescParts.length > 0
      ? `⚡ Filtro Admin: ${filterDescParts.join(' | ')}`
      : `📋 Todos los productos del depósito`;

    headerBar.innerHTML = `
      <div class="bg-white dark:bg-gray-800 rounded-3xl p-5 shadow-lg border border-gray-100 dark:border-gray-700 space-y-4">
        <div class="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
          <div>
            <div class="flex items-center space-x-2">
              <span class="text-xs font-mono px-3 py-1 bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-300 rounded-xl font-black">Depósito: ${currentDep}</span>
              <span class="text-xs text-gray-500 dark:text-gray-400 font-medium">${filterInfo}</span>
            </div>
            <h3 class="text-xl sm:text-2xl font-black text-gray-800 dark:text-white mt-1">Conteo Físico - Depósito ${currentDep}</h3>
          </div>

          <!-- Pestañas de Vista: Pendientes vs Listos vs Pasar Cantidad Valery vs Ya Enviados -->
          <div class="flex flex-wrap items-center gap-2 self-stretch md:self-auto">
            <button id="btn-inv-subview-pending" class="flex-1 sm:flex-none px-4 py-2.5 rounded-2xl font-black text-xs sm:text-sm transition-all flex items-center justify-center space-x-1.5 ${currentActiveTab === 'pending' ? 'bg-blue-600 text-white shadow-lg shadow-blue-500/25 ring-2 ring-blue-600' : 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-200'}">
              <span>📋 Pendientes</span>
              <span class="px-2 py-0.5 rounded-full text-xs ${currentActiveTab === 'pending' ? 'bg-white text-blue-600' : 'bg-gray-200 text-gray-700'}">${pendingCount}</span>
            </button>
            <button id="btn-inv-subview-ready" class="flex-1 sm:flex-none px-4 py-2.5 rounded-2xl font-black text-xs sm:text-sm transition-all flex items-center justify-center space-x-1.5 ${currentActiveTab === 'ready' ? 'bg-emerald-600 text-white shadow-lg shadow-emerald-500/25 ring-2 ring-emerald-600' : 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 hover:bg-emerald-100'}">
              <span>✅ Listos</span>
              <span class="px-2 py-0.5 rounded-full text-xs font-extrabold ${currentActiveTab === 'ready' ? 'bg-white text-emerald-700' : 'bg-emerald-600 text-white'}">${readyCount}</span>
            </button>
            <button id="btn-inv-subview-valery" class="flex-1 sm:flex-none px-4 py-2.5 rounded-2xl font-black text-xs sm:text-sm transition-all flex items-center justify-center space-x-1.5 ${currentActiveTab === 'valery' ? 'bg-gradient-to-r from-purple-600 to-indigo-600 text-white shadow-lg shadow-purple-500/25 ring-2 ring-purple-600' : 'bg-purple-50 dark:bg-purple-950/40 text-purple-800 dark:text-purple-300 hover:bg-purple-100'}">
              <span>⚡ Pasar a Valery</span>
              <span class="px-2 py-0.5 rounded-full text-xs font-extrabold ${currentActiveTab === 'valery' ? 'bg-white text-purple-800' : 'bg-purple-600 text-white'}">${valeryCount}</span>
            </button>
            ${sentCount > 0 ? `
            <button id="btn-inv-subview-sent" class="flex-1 sm:flex-none px-4 py-2.5 rounded-2xl font-black text-xs sm:text-sm transition-all flex items-center justify-center space-x-1.5 ${currentActiveTab === 'sent' ? 'bg-orange-600 text-white shadow-lg shadow-orange-500/25 ring-2 ring-orange-600' : 'bg-orange-50 dark:bg-orange-950/40 text-orange-800 dark:text-orange-300 hover:bg-orange-100'}">
              <span>📦 Ya Enviados</span>
              <span class="px-2 py-0.5 rounded-full text-xs font-extrabold ${currentActiveTab === 'sent' ? 'bg-white text-orange-700' : 'bg-orange-600 text-white'}">${sentCount}</span>
            </button>
            ` : ''}
            ${totalCounted > 0 ? `
              <button id="btn-quick-submit-header" class="w-full sm:w-auto px-4 py-2.5 bg-gradient-to-r from-emerald-600 to-teal-700 hover:from-emerald-700 hover:to-teal-800 text-white font-black text-xs rounded-2xl shadow transition-all flex items-center justify-center space-x-1.5">
                <span>📤</span>
                <span>Enviar (${totalCounted})</span>
              </button>
            ` : ''}
          </div>
        </div>

        <!-- Barra de Progreso -->
        <div class="space-y-1.5 pt-1 border-t border-gray-100 dark:border-gray-700/60">
          <div class="flex justify-between text-xs font-extrabold text-gray-500">
            <span>Progreso del Depósito</span>
            <span class="text-blue-600 dark:text-blue-400 font-mono">${totalCounted} de ${totalDeposit} listos (${percent}%) • Normal: ${readyCount} | Valery: ${valeryCount}</span>
          </div>
          <div class="w-full h-3 bg-gray-100 dark:bg-gray-700 rounded-full overflow-hidden p-0.5">
            <div class="h-full bg-gradient-to-r from-blue-500 via-teal-500 to-emerald-500 transition-all duration-500 rounded-full" style="width: ${percent}%"></div>
          </div>
        </div>
      </div>
    `;

    document.getElementById('btn-inv-subview-pending')?.addEventListener('click', async () => {
      currentActiveTab = 'pending';
      renderInventoryViews();
      try {
        await loadInventoryFilterConfig();
        renderInventoryViews();
        if (window.renderDepartments) window.renderDepartments();
      } catch (e) {}
    });

    document.getElementById('btn-inv-subview-ready')?.addEventListener('click', async () => {
      currentActiveTab = 'ready';
      renderInventoryViews();
      try {
        await loadInventoryFilterConfig();
        renderInventoryViews();
        if (window.renderDepartments) window.renderDepartments();
      } catch (e) {}
    });

    document.getElementById('btn-inv-subview-valery')?.addEventListener('click', async () => {
      currentActiveTab = 'valery';
      renderInventoryViews();
      try {
        await loadInventoryFilterConfig();
        renderInventoryViews();
        if (window.renderDepartments) window.renderDepartments();
      } catch (e) {}
    });

    document.getElementById('btn-inv-subview-sent')?.addEventListener('click', async () => {
      currentActiveTab = 'sent';
      renderInventoryViews();
      try {
        await loadInventoryFilterConfig();
        renderInventoryViews();
      } catch (e) {}
    });

    document.getElementById('btn-quick-submit-header')?.addEventListener('click', () => {
      showSubmitConfirmationModal(currentDep);
    });
  }

  /**
   * Renderiza la vista correspondiente (Pendientes, Productos Listos o Pasar Cantidad Valery)
   */
  function renderInventoryViews() {
    const mainGrid = document.getElementById('products-grid');
    if (!mainGrid) return;

    let readyContainer = document.getElementById('inventory-ready-container');
    if (!readyContainer) {
      readyContainer = document.createElement('div');
      readyContainer.id = 'inventory-ready-container';
      readyContainer.className = 'container mx-auto px-4 py-4 space-y-4 hidden';
      mainGrid.parentElement.insertBefore(readyContainer, mainGrid.nextSibling);
    }

    let valeryContainer = document.getElementById('inventory-valery-container');
    if (!valeryContainer) {
      valeryContainer = document.createElement('div');
      valeryContainer.id = 'inventory-valery-container';
      valeryContainer.className = 'container mx-auto px-4 py-4 space-y-4 hidden';
      mainGrid.parentElement.insertBefore(valeryContainer, readyContainer ? readyContainer.nextSibling : mainGrid.nextSibling);
    }

    let sentContainer = document.getElementById('inventory-sent-container');
    if (!sentContainer) {
      sentContainer = document.createElement('div');
      sentContainer.id = 'inventory-sent-container';
      sentContainer.className = 'container mx-auto px-4 py-4 space-y-4 hidden';
      mainGrid.parentElement.insertBefore(sentContainer, valeryContainer ? valeryContainer.nextSibling : mainGrid.nextSibling);
    }

    const currentDep = getCurrentDeposit();
    updateInventoryHeaderCounters();

    const noProductsDiv = document.getElementById('no-products');

    if (currentActiveTab === 'ready' && currentDep !== 'UNASSIGNED') {
      mainGrid.classList.add('hidden');
      valeryContainer.classList.add('hidden');
      sentContainer.classList.add('hidden');
      if (noProductsDiv) noProductsDiv.classList.add('hidden');
      readyContainer.classList.remove('hidden');
      renderReadySectionContent(readyContainer, currentDep);
    } else if (currentActiveTab === 'valery' && currentDep !== 'UNASSIGNED') {
      mainGrid.classList.add('hidden');
      readyContainer.classList.add('hidden');
      sentContainer.classList.add('hidden');
      if (noProductsDiv) noProductsDiv.classList.add('hidden');
      valeryContainer.classList.remove('hidden');
      renderValerySectionContent(valeryContainer, currentDep);
    } else if (currentActiveTab === 'sent' && currentDep !== 'UNASSIGNED') {
      mainGrid.classList.add('hidden');
      readyContainer.classList.add('hidden');
      valeryContainer.classList.add('hidden');
      if (noProductsDiv) noProductsDiv.classList.add('hidden');
      sentContainer.classList.remove('hidden');
      renderSentSectionContent(sentContainer, currentDep);
    } else {
      readyContainer.classList.add('hidden');
      valeryContainer.classList.add('hidden');
      sentContainer.classList.add('hidden');
      mainGrid.classList.remove('hidden');

      // Si estamos en un depósito específico y no quedan pendientes pero sí hay listos o valery
      const pendingList = getPendingProductsForDeposit(currentDep);
      const readyList = getReadyProductsForDeposit(currentDep);
      const valeryList = getValeryProductsForDeposit(currentDep);
      const sentList = getSentProductsForDeposit(currentDep);

      if (currentDep !== 'UNASSIGNED' && pendingList.length === 0) {
        if (noProductsDiv) noProductsDiv.classList.add('hidden');
        if (readyList.length > 0) {
          currentActiveTab = 'ready';
          mainGrid.classList.add('hidden');
          valeryContainer.classList.add('hidden');
          sentContainer.classList.add('hidden');
          readyContainer.classList.remove('hidden');
          renderReadySectionContent(readyContainer, currentDep);
          return;
        } else if (valeryList.length > 0) {
          currentActiveTab = 'valery';
          mainGrid.classList.add('hidden');
          readyContainer.classList.add('hidden');
          sentContainer.classList.add('hidden');
          valeryContainer.classList.remove('hidden');
          renderValerySectionContent(valeryContainer, currentDep);
          return;
        } else if (sentList.length > 0) {
          currentActiveTab = 'sent';
          mainGrid.classList.add('hidden');
          readyContainer.classList.add('hidden');
          valeryContainer.classList.add('hidden');
          sentContainer.classList.remove('hidden');
          renderSentSectionContent(sentContainer, currentDep);
          return;
        } else {
          mainGrid.innerHTML = `
            <div class="col-span-full bg-white dark:bg-gray-800 rounded-3xl p-10 text-center shadow border border-gray-100 dark:border-gray-700 space-y-3">
              <p class="text-3xl">📦</p>
              <h4 class="text-lg font-bold text-gray-800 dark:text-white">No hay productos pendientes en Depósito ${currentDep} con los filtros actuales</h4>
              <p class="text-xs text-gray-500 max-w-sm mx-auto">
                Revisa los filtros fijados por el Administrador o asigna productos desde <strong>"⚠️ Por Asignar"</strong>.
              </p>
            </div>
          `;
        }
      }
    }
  }

  /**
   * Renderiza el contenido del apartado "Productos Listos - Depósito [X]"
   */
  function renderReadySectionContent(container, deposito) {
    const readyItems = getReadyProductsForDeposit(deposito);
    const totalPiezas = readyItems.reduce((acc, it) => acc + (parseInt(it.cantidad_fisica) || 0), 0);
    const totalGMayor = readyItems.reduce((acc, it) => acc + (parseFloat(it.subtotal_gmayor) || 0), 0);

    if (readyItems.length === 0) {
      container.innerHTML = `
        <div class="bg-white dark:bg-gray-800 rounded-3xl p-10 text-center shadow-xl border border-gray-100 dark:border-gray-700 space-y-4">
          <div class="w-16 h-16 rounded-2xl bg-gray-100 dark:bg-gray-700 flex items-center justify-center text-3xl mx-auto">
            📦
          </div>
          <h3 class="text-xl font-bold text-gray-800 dark:text-white">Aún no hay productos en "Listos" para Depósito ${deposito}</h3>
          <p class="text-sm text-gray-500 max-w-md mx-auto">
            Ingresa a la pestaña <strong>"📋 Pendientes"</strong>, coloca la cantidad física que contaste y presiona <strong>"✅ Marcar Listo"</strong> para trasladar los productos aquí.
          </p>
          <button id="go-back-to-pending-btn" class="px-6 py-3 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-2xl transition-all shadow-md">
            Ir a Productos Pendientes
          </button>
        </div>
      `;
      container.querySelector('#go-back-to-pending-btn')?.addEventListener('click', () => {
        currentActiveTab = 'pending';
        renderInventoryViews();
      });
      return;
    }

    container.innerHTML = `
      <div class="space-y-4 animate-fade-in">
        <!-- Resumen de Totales y Botón de Enviar Cantidades del Día -->
        <div class="bg-gradient-to-r from-emerald-600 via-teal-600 to-emerald-700 rounded-3xl p-6 text-white shadow-2xl flex flex-col md:flex-row justify-between items-start md:items-center gap-6">
          <div class="space-y-2">
            <div class="flex items-center space-x-2">
              <span class="px-3 py-1 bg-white/20 rounded-full text-xs font-bold uppercase tracking-wider">Apartado de Conteo Listo</span>
              <button id="return-to-pending-top-btn" class="text-xs bg-white/10 hover:bg-white/30 px-3 py-1 rounded-full font-bold transition-colors">
                ⬅ Volver a Pendientes
              </button>
            </div>
            <h2 class="text-2xl sm:text-3xl font-black">Productos Listos - Depósito ${deposito}</h2>
            <div class="flex flex-wrap items-center gap-4 text-sm font-semibold text-emerald-100 pt-1">
              <span>📋 <strong>${readyItems.length}</strong> productos</span>
              <span>•</span>
              <span>🔢 <strong>${totalPiezas}</strong> piezas contadas</span>
              <span>•</span>
              <span>💵 <strong>$${totalGMayor.toFixed(2)}</strong> valor G.Mayor</span>
            </div>
          </div>

          <!-- Botón de Envío de Jornada / Pedido de Inventario -->
          <button id="btn-submit-day-inventory" class="w-full md:w-auto px-8 py-4 bg-white text-emerald-800 hover:bg-emerald-50 rounded-2xl font-black text-base shadow-2xl transition-all transform active:scale-95 flex items-center justify-center space-x-3">
            <span class="text-2xl">📤</span>
            <div class="text-left">
              <span class="block text-xs uppercase tracking-wider text-emerald-600 font-extrabold">Finalizar Conteo</span>
              <span class="block text-base leading-tight">Enviar Cantidades del Día</span>
            </div>
          </button>
        </div>

        <!-- Tabla / Lista de Productos Listos -->
        <div class="bg-white dark:bg-gray-800 rounded-3xl shadow-lg border border-gray-100 dark:border-gray-700 overflow-hidden">
          <div class="p-4 border-b border-gray-100 dark:border-gray-700 flex justify-between items-center bg-gray-50 dark:bg-gray-800/80">
            <h3 class="font-bold text-gray-800 dark:text-white text-base">Detalle de Productos Verificados (${readyItems.length})</h3>
            <span class="text-xs text-gray-500">Puedes corregir, pasar a Valery o regresar a pendientes</span>
          </div>

          <div class="divide-y divide-gray-100 dark:divide-gray-700" id="ready-items-list-container">
            ${readyItems.map(item => {
              const diff = item.diferencia || 0;
              let diffBadge = '';
              if (diff === 0) {
                diffBadge = '<span class="text-xs font-bold px-2.5 py-1 bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-300 rounded-lg">✓ Exacto (0)</span>';
              } else if (diff < 0) {
                diffBadge = `<span class="text-xs font-bold px-2.5 py-1 bg-red-100 text-red-800 dark:bg-red-900/50 dark:text-red-300 rounded-lg">⚠️ Faltan ${Math.abs(diff)}</span>`;
              } else {
                diffBadge = `<span class="text-xs font-bold px-2.5 py-1 bg-blue-100 text-blue-800 dark:bg-blue-900/50 dark:text-blue-300 rounded-lg">➕ Sobran ${diff}</span>`;
              }

              return `
                <div class="p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 hover:bg-gray-50 dark:hover:bg-gray-700/50 transition-colors" data-code="${item.codigo}">
                  <div class="flex items-center space-x-3 flex-1 min-w-0">
                    <div class="w-12 h-12 rounded-2xl bg-gray-100 dark:bg-gray-700 flex items-center justify-center text-lg font-bold text-gray-400 flex-shrink-0">
                      📦
                    </div>
                    <div class="min-w-0">
                      <p class="font-bold text-gray-800 dark:text-white text-sm truncate">${item.descripcion}</p>
                      <div class="flex flex-wrap items-center gap-2 text-xs text-gray-500 pt-0.5">
                        <span class="font-mono font-semibold text-gray-700 dark:text-gray-300">${item.codigo}</span>
                        <span>•</span>
                        <span>Stock Sist: <strong>${item.stock_sistema}</strong></span>
                        <span>•</span>
                        <span>G.Mayor: <strong>$${item.precio_gmayor.toFixed(2)}</strong></span>
                        <span>•</span>
                        <span>Hora: ${item.hora || ''}</span>
                      </div>
                    </div>
                  </div>

                  <div class="flex items-center space-x-3 self-end sm:self-center">
                    <div class="text-right">
                      <div class="flex items-center justify-end space-x-2">
                        <span class="text-xs text-gray-400 uppercase font-bold">Físico:</span>
                        <span class="text-xl font-black text-emerald-600 dark:text-emerald-400 font-mono">${item.cantidad_fisica}</span>
                      </div>
                      <div class="pt-0.5">${diffBadge}</div>
                    </div>

                    <!-- Botones de Acción para el Producto Listo -->
                    <div class="flex items-center space-x-1 pl-2 border-l border-gray-200 dark:border-gray-700">
                      <button class="btn-edit-ready p-2 rounded-xl text-blue-600 hover:bg-blue-50 dark:hover:bg-gray-700 transition-colors" title="Modificar cantidad" data-code="${item.codigo}" data-qty="${item.cantidad_fisica}">
                        ✏️
                      </button>
                      <button class="btn-transfer-to-valery p-2 rounded-xl text-purple-600 hover:bg-purple-50 dark:hover:bg-gray-700 transition-colors" title="Pasar a Modo Valery" data-code="${item.codigo}">
                        ⚡
                      </button>
                      <button class="btn-return-pending p-2 rounded-xl text-gray-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-gray-700 transition-colors" title="Regresar a Pendientes" data-code="${item.codigo}">
                        ↩️
                      </button>
                    </div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      </div>
    `;

    container.querySelector('#return-to-pending-top-btn')?.addEventListener('click', () => {
      currentActiveTab = 'pending';
      renderInventoryViews();
    });

    container.querySelector('#btn-submit-day-inventory')?.addEventListener('click', () => {
      showSubmitConfirmationModal(deposito);
    });

    container.querySelectorAll('.btn-edit-ready').forEach(btn => {
      btn.addEventListener('click', async () => {
        const code = btn.dataset.code;
        const currentQ = btn.dataset.qty;
        const newQtyStr = prompt(`Ingresa la nueva cantidad física para ${code}:`, currentQ);
        if (newQtyStr !== null && newQtyStr.trim() !== '') {
          const val = parseInt(newQtyStr);
          if (!isNaN(val) && val >= 0) {
            await markProductAsReady(code, val, deposito);
            renderInventoryViews();
          } else {
            alert('Por favor ingresa un número válido.');
          }
        }
      });
    });

    container.querySelectorAll('.btn-transfer-to-valery').forEach(btn => {
      btn.addEventListener('click', async () => {
        const code = btn.dataset.code;
        if (confirm(`¿Pasar el producto ${code} al apartado "Pasar Cantidad Valery"?`)) {
          await transferReadyToValery(code, deposito);
        }
      });
    });

    container.querySelectorAll('.btn-return-pending').forEach(btn => {
      btn.addEventListener('click', async () => {
        const code = btn.dataset.code;
        if (confirm(`¿Regresar el producto ${code} a la lista de pendientes?`)) {
          btn.disabled = true;
          btn.textContent = '⏳';
          await unmarkProductReady(code, deposito);
        }
      });
    });
  }

  /**
   * Renderiza el contenido del apartado especial "Pasar Cantidad Valery - Depósito [X]"
   */
  function renderValerySectionContent(container, deposito) {
    const valeryItems = getValeryProductsForDeposit(deposito);
    const totalPiezas = valeryItems.reduce((acc, it) => acc + (parseInt(it.cantidad_fisica) || 0), 0);
    const totalGMayor = valeryItems.reduce((acc, it) => acc + (parseFloat(it.subtotal_gmayor) || 0), 0);

    if (valeryItems.length === 0) {
      container.innerHTML = `
        <div class="bg-white dark:bg-gray-800 rounded-3xl p-10 text-center shadow-xl border border-gray-100 dark:border-gray-700 space-y-4">
          <div class="w-16 h-16 rounded-2xl bg-purple-100 dark:bg-purple-900/40 text-purple-600 dark:text-purple-300 flex items-center justify-center text-3xl mx-auto">
            ⚡
          </div>
          <h3 class="text-xl font-bold text-gray-800 dark:text-white">Aún no hay productos en "Pasar Cantidad Valery" para Depósito ${deposito}</h3>
          <p class="text-sm text-gray-500 max-w-md mx-auto">
            Este apartado es para productos donde la mercancía nueva no se toca y se requiere transferir o actualizar el conteo en Valery.
            En <strong>"📋 Pendientes"</strong>, coloca la cantidad y presiona <strong>"⚡ Pasar a Valery"</strong>.
          </p>
          <button id="go-back-to-pending-from-valery-btn" class="px-6 py-3 bg-purple-600 hover:bg-purple-700 text-white font-bold rounded-2xl transition-all shadow-md">
            Ir a Productos Pendientes
          </button>
        </div>
      `;
      container.querySelector('#go-back-to-pending-from-valery-btn')?.addEventListener('click', () => {
        currentActiveTab = 'pending';
        renderInventoryViews();
      });
      return;
    }

    container.innerHTML = `
      <div class="space-y-4 animate-fade-in">
        <!-- Banner Encabezado Valery con Gradiente Púrpura/Índigo -->
        <div class="bg-gradient-to-r from-purple-700 via-indigo-700 to-blue-800 rounded-3xl p-6 text-white shadow-2xl flex flex-col md:flex-row justify-between items-start md:items-center gap-6">
          <div class="space-y-2">
            <div class="flex items-center space-x-2">
              <span class="px-3 py-1 bg-white/20 rounded-full text-xs font-black uppercase tracking-wider flex items-center gap-1">
                <span>⚡</span>
                <span>Apartado Especial: Pasar Cantidad Valery</span>
              </span>
              <button id="return-to-pending-top-valery-btn" class="text-xs bg-white/10 hover:bg-white/30 px-3 py-1 rounded-full font-bold transition-colors">
                ⬅ Volver a Pendientes
              </button>
            </div>
            <h2 class="text-2xl sm:text-3xl font-black">Pasar Cantidad Valery - Depósito ${deposito}</h2>
            <p class="text-xs text-purple-200">Mercancía nueva no se toca • Productos destinados para actualización de inventario en el sistema Valery</p>
            <div class="flex flex-wrap items-center gap-4 text-sm font-semibold text-purple-100 pt-1">
              <span>📋 <strong>${valeryItems.length}</strong> productos</span>
              <span>•</span>
              <span>🔢 <strong>${totalPiezas}</strong> piezas para Valery</span>
              <span>•</span>
              <span>💵 <strong>$${totalGMayor.toFixed(2)}</strong> valor G.Mayor</span>
            </div>
          </div>

          <!-- Botones de Acción para Valery -->
          <div class="flex flex-col sm:flex-row items-center gap-3 w-full md:w-auto">
            <button id="btn-export-valery-excel" class="w-full sm:w-auto px-5 py-3.5 bg-white/15 hover:bg-white/25 border border-white/30 text-white rounded-2xl font-black text-xs shadow transition-all flex items-center justify-center space-x-2">
              <span>📥</span>
              <span>Descargar Excel Valery</span>
            </button>
            <button id="btn-submit-day-valery" class="w-full sm:w-auto px-6 py-3.5 bg-white text-purple-900 hover:bg-purple-50 rounded-2xl font-black text-sm shadow-xl transition-all transform active:scale-95 flex items-center justify-center space-x-2">
              <span>📤</span>
              <span>Finalizar Conteo</span>
            </button>
          </div>
        </div>

        <!-- Tabla / Lista de Productos en Modo Valery -->
        <div class="bg-white dark:bg-gray-800 rounded-3xl shadow-lg border border-gray-100 dark:border-gray-700 overflow-hidden">
          <div class="p-4 border-b border-gray-100 dark:border-gray-700 flex justify-between items-center bg-purple-50/60 dark:bg-gray-800/80">
            <div>
              <h3 class="font-bold text-gray-800 dark:text-white text-base flex items-center gap-2">
                <span>⚡</span>
                <span>Productos Seleccionados para Valery (${valeryItems.length})</span>
              </h3>
              <p class="text-[11px] text-gray-500">Se exportarán con la etiqueta "PASAR CANTIDAD VALERY"</p>
            </div>
            <button id="btn-export-valery-excel-table" class="px-3 py-1.5 bg-purple-600 hover:bg-purple-700 text-white font-bold text-xs rounded-xl shadow transition-colors flex items-center space-x-1">
              <span>📥 Excel Valery</span>
            </button>
          </div>

          <div class="divide-y divide-gray-100 dark:divide-gray-700" id="valery-items-list-container">
            ${valeryItems.map(item => {
              const diff = item.diferencia || 0;
              let diffBadge = '';
              if (diff === 0) {
                diffBadge = '<span class="text-xs font-bold px-2.5 py-1 bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-300 rounded-lg">✓ Exacto (0)</span>';
              } else if (diff < 0) {
                diffBadge = `<span class="text-xs font-bold px-2.5 py-1 bg-red-100 text-red-800 dark:bg-red-900/50 dark:text-red-300 rounded-lg">⚠️ Faltan ${Math.abs(diff)}</span>`;
              } else {
                diffBadge = `<span class="text-xs font-bold px-2.5 py-1 bg-blue-100 text-blue-800 dark:bg-blue-900/50 dark:text-blue-300 rounded-lg">➕ Sobran ${diff}</span>`;
              }

              return `
                <div class="p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 hover:bg-purple-50/30 dark:hover:bg-gray-700/50 transition-colors" data-code="${item.codigo}">
                  <div class="flex items-center space-x-3 flex-1 min-w-0">
                    <div class="w-12 h-12 rounded-2xl bg-purple-100 dark:bg-purple-900/50 text-purple-700 dark:text-purple-300 flex items-center justify-center text-xl font-bold flex-shrink-0">
                      ⚡
                    </div>
                    <div class="min-w-0">
                      <div class="flex items-center gap-2">
                        <p class="font-bold text-gray-800 dark:text-white text-sm truncate">${item.descripcion}</p>
                        <span class="text-[10px] font-black uppercase px-2 py-0.5 bg-purple-100 text-purple-800 dark:bg-purple-900/60 dark:text-purple-300 rounded-md">Modo Valery</span>
                      </div>
                      <div class="flex flex-wrap items-center gap-2 text-xs text-gray-500 pt-0.5">
                        <span class="font-mono font-semibold text-gray-700 dark:text-gray-300">${item.codigo}</span>
                        <span>•</span>
                        <span>Stock Sist: <strong>${item.stock_sistema}</strong></span>
                        <span>•</span>
                        <span>G.Mayor: <strong>$${item.precio_gmayor.toFixed(2)}</strong></span>
                        <span>•</span>
                        <span>Hora: ${item.hora || ''}</span>
                      </div>
                    </div>
                  </div>

                  <div class="flex items-center space-x-3 self-end sm:self-center">
                    <div class="text-right">
                      <div class="flex items-center justify-end space-x-2">
                        <span class="text-xs text-purple-600 dark:text-purple-400 uppercase font-black">Valery:</span>
                        <span class="text-xl font-black text-purple-700 dark:text-purple-300 font-mono">${item.cantidad_fisica}</span>
                      </div>
                      <div class="pt-0.5">${diffBadge}</div>
                    </div>

                    <!-- Botones de Acción para el Producto en Modo Valery -->
                    <div class="flex items-center space-x-1 pl-2 border-l border-gray-200 dark:border-gray-700">
                      <button class="btn-edit-valery p-2 rounded-xl text-purple-600 hover:bg-purple-50 dark:hover:bg-gray-700 transition-colors" title="Modificar cantidad" data-code="${item.codigo}" data-qty="${item.cantidad_fisica}">
                        ✏️
                      </button>
                      <button class="btn-transfer-to-ready p-2 rounded-xl text-emerald-600 hover:bg-emerald-50 dark:hover:bg-gray-700 transition-colors" title="Mover a Listos Normal" data-code="${item.codigo}">
                        🔄
                      </button>
                      <button class="btn-return-pending-valery p-2 rounded-xl text-gray-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-gray-700 transition-colors" title="Regresar a Pendientes" data-code="${item.codigo}">
                        ↩️
                      </button>
                    </div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      </div>
    `;

    container.querySelector('#return-to-pending-top-valery-btn')?.addEventListener('click', () => {
      currentActiveTab = 'pending';
      renderInventoryViews();
    });

    const exportBtn1 = container.querySelector('#btn-export-valery-excel');
    const exportBtn2 = container.querySelector('#btn-export-valery-excel-table');
    const triggerExport = () => exportValeryExcel(deposito);
    exportBtn1?.addEventListener('click', triggerExport);
    exportBtn2?.addEventListener('click', triggerExport);

    container.querySelector('#btn-submit-day-valery')?.addEventListener('click', () => {
      showSubmitConfirmationModal(deposito);
    });

    container.querySelectorAll('.btn-edit-valery').forEach(btn => {
      btn.addEventListener('click', async () => {
        const code = btn.dataset.code;
        const currentQ = btn.dataset.qty;
        const newQtyStr = prompt(`Ingresa la nueva cantidad para ${code} (Modo Valery):`, currentQ);
        if (newQtyStr !== null && newQtyStr.trim() !== '') {
          const val = parseInt(newQtyStr);
          if (!isNaN(val) && val >= 0) {
            await markProductAsValery(code, val, deposito);
            renderInventoryViews();
          } else {
            alert('Por favor ingresa un número válido.');
          }
        }
      });
    });

    container.querySelectorAll('.btn-transfer-to-ready').forEach(btn => {
      btn.addEventListener('click', async () => {
        const code = btn.dataset.code;
        if (confirm(`¿Mover el producto ${code} de "Valery" al apartado de "Listos Normal"?`)) {
          await transferValeryToReady(code, deposito);
        }
      });
    });

    container.querySelectorAll('.btn-return-pending-valery').forEach(btn => {
      btn.addEventListener('click', async () => {
        const code = btn.dataset.code;
        if (confirm(`¿Regresar el producto ${code} a la lista de pendientes?`)) {
          btn.disabled = true;
          btn.textContent = '⏳';
          await unmarkProductValery(code, deposito);
        }
      });
    });
  }

  /**
   * Exporta a Excel (.xlsx) únicamente los productos en modo "Pasar Cantidad Valery"
   */
  function exportValeryExcel(deposito) {
    if (!window.XLSX) {
      alert('Error: Librería de Excel no cargada.');
      return;
    }
    const currentDep = (deposito || getCurrentDeposit()).trim().toUpperCase();
    const valeryItems = getValeryProductsForDeposit(currentDep);
    if (valeryItems.length === 0) {
      alert(`No hay productos en "Pasar Cantidad Valery" para el depósito ${currentDep}.`);
      return;
    }

    const now = new Date();
    const fecha = now.toISOString().split('T')[0];
    const hora = now.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
    const currentUser = window.currentUser || {};
    const userName = currentUser.name || 'Personal de Inventario';

    const rows = valeryItems.map(it => {
      const diff = it.diferencia || 0;
      let estadoDiff = 'EXACTO';
      if (diff < 0) estadoDiff = `FALTANTE (${Math.abs(diff)})`;
      if (diff > 0) estadoDiff = `SOBRANTE (+${diff})`;

      return {
        'Modo / Destino': 'PASAR CANTIDAD VALERY',
        'Depósito': currentDep,
        'Código Producto': it.codigo,
        'Descripción': it.descripcion,
        'Stock Sistema Actual': it.stock_sistema || 0,
        'Cantidad Física (Ajuste Valery)': it.cantidad_fisica || 0,
        'Diferencia': diff,
        'Estado': estadoDiff,
        'Precio G.Mayor ($)': parseFloat(it.precio_gmayor) || 0,
        'Total Valor G.Mayor ($)': parseFloat(it.subtotal_gmayor) || 0,
        'Usuario': userName,
        'Fecha Conteo': fecha,
        'Hora': it.hora || hora
      };
    });

    const ws = window.XLSX.utils.json_to_sheet(rows);
    const wb = window.XLSX.utils.book_new();
    window.XLSX.utils.book_append_sheet(wb, ws, "Pasar Valery");

    const fileName = `Valery_Ajuste_Dep_${currentDep}_${fecha}.xlsx`;
    window.XLSX.writeFile(wb, fileName);
  }

  // ============================================================
  // UI: APARTADO "YA ENVIADOS" — HISTORIAL DE PEDIDOS ENVIADOS
  // ============================================================

  /**
   * Renderiza la vista de productos Ya Enviados en pedidos anteriores para este depósito
   */
  function renderSentSectionContent(container, deposito) {
    const sentItems = getSentProductsForDeposit(deposito);

    // Agrupar por folio para mostrar pedidos separados
    const folioMap = new Map();
    sentItems.forEach(it => {
      const folio = it.folio || 'SIN_FOLIO';
      if (!folioMap.has(folio)) {
        folioMap.set(folio, { folio, fechaEnvio: it.fechaEnvio, items: [] });
      }
      folioMap.get(folio).items.push(it);
    });
    const pedidos = Array.from(folioMap.values())
      .sort((a, b) => (b.fechaEnvio || '').localeCompare(a.fechaEnvio || ''));

    if (sentItems.length === 0) {
      container.innerHTML = `
        <div class="bg-white dark:bg-gray-800 rounded-3xl p-10 text-center shadow-xl border border-gray-100 dark:border-gray-700 space-y-4">
          <div class="w-16 h-16 rounded-2xl bg-orange-100 dark:bg-orange-900/40 flex items-center justify-center text-3xl mx-auto">📭</div>
          <h3 class="text-xl font-bold text-gray-800 dark:text-white">No hay pedidos enviados aún para Depósito ${deposito}</h3>
          <p class="text-sm text-gray-500 max-w-md mx-auto">
            Cuando envíes un conteo con <strong>"📤 Enviar del Día"</strong>, los productos aparecerán aquí separados del flujo de pendientes.
          </p>
          <button id="go-back-to-pending-from-sent-btn" class="px-6 py-3 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-2xl transition-all shadow-md">
            ← Volver a Pendientes
          </button>
        </div>
      `;
      container.querySelector('#go-back-to-pending-from-sent-btn')?.addEventListener('click', () => {
        currentActiveTab = 'pending';
        renderInventoryViews();
      });
      return;
    }

    const totalPiezas = sentItems.reduce((acc, it) => acc + (parseInt(it.cantidad_fisica) || 0), 0);
    const totalValor = sentItems.reduce((acc, it) => acc + (parseFloat(it.subtotal_gmayor) || 0), 0);
    const totalProductos = sentItems.length;

    container.innerHTML = `
      <div class="bg-white dark:bg-gray-800 rounded-3xl shadow-xl border border-orange-200 dark:border-orange-900/50 overflow-hidden">
        <!-- Header -->
        <div class="bg-gradient-to-r from-orange-500 to-amber-600 p-5 text-white">
          <div class="flex items-center justify-between flex-wrap gap-3">
            <div class="flex items-center space-x-3">
              <div class="w-12 h-12 rounded-2xl bg-white/20 flex items-center justify-center text-2xl shadow-inner">📦</div>
              <div>
                <h3 class="text-xl font-black">Ya Enviados — Depósito ${deposito}</h3>
                <p class="text-orange-100 text-xs">${pedidos.length} pedido(s) • ${totalProductos} productos • ${totalPiezas} piezas</p>
              </div>
            </div>
            <div class="flex items-center gap-2 flex-wrap">
              <button id="return-to-pending-from-sent-top-btn" class="px-3.5 py-2 bg-white/20 hover:bg-white/30 text-white font-bold text-xs rounded-xl transition-all flex items-center space-x-1.5">
                <span>📋</span><span>Volver a Pendientes</span>
              </button>
            </div>
          </div>

          <!-- Resumen financiero -->
          <div class="mt-4 grid grid-cols-3 gap-3">
            <div class="bg-white/15 rounded-xl p-3 text-center">
              <p class="text-xs text-orange-100 font-bold uppercase">Pedidos</p>
              <p class="text-2xl font-black">${pedidos.length}</p>
            </div>
            <div class="bg-white/15 rounded-xl p-3 text-center">
              <p class="text-xs text-orange-100 font-bold uppercase">Productos</p>
              <p class="text-2xl font-black">${totalProductos}</p>
            </div>
            <div class="bg-white/15 rounded-xl p-3 text-center">
              <p class="text-xs text-orange-100 font-bold uppercase">Valor G.Mayor</p>
              <p class="text-lg font-black">$${totalValor.toFixed(2)}</p>
            </div>
          </div>
        </div>

        <!-- Selector de Pedido Específico -->
        <div class="p-4 bg-orange-50/80 dark:bg-gray-800/90 border-b border-orange-100 dark:border-gray-700 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
          <div class="flex items-center space-x-2 w-full sm:w-auto">
            <label class="text-xs font-black uppercase text-orange-950 dark:text-orange-200 flex-shrink-0">Ver Pedido:</label>
            <select id="sent-order-filter" class="flex-1 sm:flex-initial px-3 py-2 bg-white dark:bg-gray-700 border border-orange-200 dark:border-gray-600 rounded-xl text-xs font-bold text-gray-800 dark:text-white shadow-sm">
              ${pedidos.map((p, idx) => `
                <option value="${p.folio}" ${idx === 0 ? 'selected' : ''}>
                  ${idx === 0 ? '⭐ Último Pedido: ' : 'Pedido Anterior: '}${p.folio} (${p.items.length} productos)
                </option>
              `).join('')}
              <option value="ALL">📦 Ver Todos los Pedidos Acumulados (${pedidos.length} pedidos • ${totalProductos} productos)</option>
            </select>
          </div>
          <p class="text-[11px] text-gray-500 dark:text-gray-400">Muestra exclusivamente los productos de cada envío por separado</p>
        </div>

        <!-- Lista de pedidos agrupados por folio -->
        <div class="divide-y divide-gray-100 dark:divide-gray-700/60" id="sent-pedidos-list">
          ${pedidos.map((pedido, pIdx) => {
            const pItems = pedido.items;
            const pPiezas = pItems.reduce((a, it) => a + (parseInt(it.cantidad_fisica) || 0), 0);
            const pValor = pItems.reduce((a, it) => a + (parseFloat(it.subtotal_gmayor) || 0), 0);
            const fechaStr = pedido.fechaEnvio ? new Date(pedido.fechaEnvio).toLocaleString('es-VE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
            const hasValery = pItems.some(it => it.modo === 'valery');
            return `
              <details class="group sent-pedido-card" data-folio="${pedido.folio}" ${pIdx === 0 ? 'open' : ''}>
                <summary class="flex items-center justify-between p-4 cursor-pointer hover:bg-orange-50 dark:hover:bg-orange-950/20 select-none gap-3 flex-wrap">
                  <div class="flex items-center space-x-3">
                    <div class="w-9 h-9 rounded-xl ${hasValery ? 'bg-purple-100 dark:bg-purple-900/40 text-purple-700' : 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700'} flex items-center justify-center text-lg font-black">
                      ${hasValery ? '⚡' : '✅'}
                    </div>
                    <div>
                      <p class="font-black text-sm text-gray-800 dark:text-white font-mono">${pedido.folio}</p>
                      <p class="text-[11px] text-gray-400">${fechaStr} • ${pItems.length} productos • ${pPiezas} piezas</p>
                    </div>
                  </div>
                  <div class="flex items-center gap-3">
                    <span class="text-sm font-bold text-emerald-600 font-mono">$${pValor.toFixed(2)}</span>
                    <button class="btn-download-sent-excel px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white font-bold rounded-xl text-xs shadow transition-all flex items-center space-x-1" data-folio="${pedido.folio}" title="Descargar este pedido en Excel">
                      <span>📥</span>
                      <span>Excel</span>
                    </button>
                    <span class="text-gray-400 group-open:rotate-180 transition-transform text-lg">▾</span>
                  </div>
                </summary>
                <div class="overflow-x-auto bg-gray-50 dark:bg-gray-900/30 border-t border-gray-100 dark:border-gray-700/40">
                  <table class="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr class="bg-gray-100 dark:bg-gray-800 text-gray-500 font-bold uppercase">
                        <th class="p-2.5 pl-4">Código</th>
                        <th class="p-2.5">Descripción</th>
                        <th class="p-2.5 text-center">Modo</th>
                        <th class="p-2.5 text-center">Cant.</th>
                        <th class="p-2.5 text-right pr-4">Subtotal</th>
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-gray-100 dark:divide-gray-800">
                      ${pItems.map(it => `
                        <tr class="hover:bg-white dark:hover:bg-gray-800/50">
                          <td class="p-2.5 pl-4 font-mono font-bold text-gray-700 dark:text-gray-300">${it.codigo}</td>
                          <td class="p-2.5 text-gray-600 dark:text-gray-400 max-w-[180px] truncate">${it.descripcion || it.codigo}</td>
                          <td class="p-2.5 text-center">
                            ${it.modo === 'valery'
                              ? '<span class="px-1.5 py-0.5 bg-purple-100 text-purple-800 dark:bg-purple-900/50 dark:text-purple-300 font-black rounded text-[10px]">⚡ Valery</span>'
                              : '<span class="px-1.5 py-0.5 bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-300 font-bold rounded text-[10px]">✅ Normal</span>'}
                          </td>
                          <td class="p-2.5 text-center font-bold text-blue-600">${it.cantidad_fisica || 0}</td>
                          <td class="p-2.5 text-right font-mono font-bold text-emerald-600 pr-4">$${(parseFloat(it.subtotal_gmayor) || 0).toFixed(2)}</td>
                        </tr>
                      `).join('')}
                    </tbody>
                  </table>
                </div>
              </details>
            `;
          }).join('')}
        </div>

        <!-- Footer -->
        <div class="p-4 bg-gray-50 dark:bg-gray-900/50 border-t border-gray-100 dark:border-gray-700">
          <button id="return-to-pending-from-sent-bottom-btn" class="w-full py-3 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-2xl transition-all shadow-md text-sm">
            ← Volver a Pendientes
          </button>
        </div>
      </div>
    `;

    container.querySelector('#return-to-pending-from-sent-top-btn')?.addEventListener('click', () => {
      currentActiveTab = 'pending';
      renderInventoryViews();
    });
    container.querySelector('#return-to-pending-from-sent-bottom-btn')?.addEventListener('click', () => {
      currentActiveTab = 'pending';
      renderInventoryViews();
    });

    // Filtro por pedido individual (para no ver todos los del depósito mezclados)
    const filterSelect = container.querySelector('#sent-order-filter');
    const updateVisibleSent = () => {
      const selected = filterSelect ? filterSelect.value : 'ALL';
      container.querySelectorAll('.sent-pedido-card').forEach(card => {
        const f = card.dataset.folio;
        if (selected === 'ALL' || f === selected) {
          card.classList.remove('hidden');
          if (f === selected || selected !== 'ALL') card.open = true;
        } else {
          card.classList.add('hidden');
          card.open = false;
        }
      });
    };
    filterSelect?.addEventListener('change', updateVisibleSent);
    updateVisibleSent(); // Por defecto muestra solo el último pedido

    // Exportar pedido individual desde el historial de Ya Enviados
    container.querySelectorAll('.btn-download-sent-excel').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        const folio = btn.dataset.folio;
        const pedido = pedidos.find(p => p.folio === folio);
        if (pedido) {
          const sessionObj = {
            folio: pedido.folio,
            fecha: pedido.fechaEnvio ? pedido.fechaEnvio.split('T')[0] : getLocalDateStr(new Date()),
            hora: (pedido.items[0] && pedido.items[0].hora) || '',
            deposito: deposito,
            user_name: 'Personal de Inventario',
            total_piezas: pedido.items.reduce((a, it) => a + (parseInt(it.cantidad_fisica) || 0), 0),
            items: pedido.items
          };
          exportSingleSessionExcel(sessionObj);
        }
      });
    });
  }

  /**
   * Modal de confirmación para el envío final de jornada (Listos Normal + Valery)
   */
  function showSubmitConfirmationModal(deposito) {
    const existing = document.getElementById('submit-inventory-modal');
    if (existing) existing.remove();

    const currentDep = (deposito || getCurrentDeposit()).trim().toUpperCase();
    const readyItems = getReadyProductsForDeposit(currentDep);
    const valeryItems = getValeryProductsForDeposit(currentDep);
    const allItems = [...readyItems, ...valeryItems];

    if (allItems.length === 0) {
      alert('⚠️ No hay productos en "Listos" ni en "Pasar Cantidad Valery" para enviar en este depósito.');
      return;
    }

    const currentUser = window.currentUser || {};
    const userName = currentUser.name || 'Personal de Inventario';
    const userRole = window.currentUserRole || 'inventario';
    const totalPiezas = allItems.reduce((acc, it) => acc + (parseInt(it.cantidad_fisica) || 0), 0);
    const totalValor = allItems.reduce((acc, it) => acc + (parseFloat(it.subtotal_gmayor) || 0), 0);

    const modal = document.createElement('div');
    modal.id = 'submit-inventory-modal';
    modal.className = 'fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50 p-4';
    modal.innerHTML = `
      <div class="bg-white dark:bg-gray-800 rounded-3xl max-w-lg w-full shadow-2xl overflow-hidden animate-fade-in border border-gray-100 dark:border-gray-700">
        <div class="bg-gradient-to-r from-emerald-600 via-teal-700 to-indigo-800 p-6 text-white text-center">
          <div class="w-16 h-16 rounded-2xl bg-white/20 flex items-center justify-center text-3xl mx-auto mb-3 shadow-inner">
            📤
          </div>
          <h3 class="text-2xl font-black">Enviar Cantidades del Día</h3>
          <p class="text-xs text-emerald-100">Se registrará como un pedido oficial de inventario</p>
        </div>

        <div class="p-6 space-y-4">
          <div class="bg-gray-50 dark:bg-gray-700/50 p-4 rounded-2xl space-y-2 border border-gray-100 dark:border-gray-700">
            <div class="flex justify-between text-sm">
              <span class="text-gray-500 font-medium">Inventarista:</span>
              <span class="font-bold text-gray-800 dark:text-white">${userName} (${userRole})</span>
            </div>
            <div class="flex justify-between text-sm">
              <span class="text-gray-500 font-medium">Depósito:</span>
              <span class="font-bold text-blue-600 dark:text-blue-400">Depósito ${currentDep}</span>
            </div>
            <div class="flex justify-between text-sm">
              <span class="text-gray-500 font-medium">Total Productos Contados:</span>
              <span class="font-bold text-gray-800 dark:text-white">${allItems.length} ítems</span>
            </div>
            <div class="grid grid-cols-2 gap-2 py-1 text-xs font-semibold">
              <div class="bg-emerald-50 dark:bg-emerald-950/40 p-2 rounded-xl text-emerald-800 dark:text-emerald-300">
                ✅ Conteo Normal: <strong>${readyItems.length}</strong>
              </div>
              <div class="bg-purple-50 dark:bg-purple-950/40 p-2 rounded-xl text-purple-800 dark:text-purple-300">
                ⚡ Pasar Valery: <strong>${valeryItems.length}</strong>
              </div>
            </div>
            <div class="flex justify-between text-sm">
              <span class="text-gray-500 font-medium">Total unidades contadas:</span>
              <span class="font-bold text-emerald-600 dark:text-emerald-400 text-base">${totalPiezas} piezas</span>
            </div>
            <div class="flex justify-between text-sm">
              <span class="text-gray-500 font-medium">Valor total a G.Mayor:</span>
              <span class="font-bold text-gray-800 dark:text-white">$${totalValor.toFixed(2)}</span>
            </div>
          </div>

          <div>
            <label class="block text-xs font-bold text-gray-600 dark:text-gray-300 mb-1">Notas u observaciones de la jornada (Opcional):</label>
            <textarea id="session-notes-input" placeholder="Ej. Conteo completado sin novedades en pasillo 1 y 2..." rows="2" class="w-full p-3 bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-xl text-sm outline-none focus:border-emerald-500"></textarea>
          </div>

          <div class="p-3 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-xl text-[11px] text-amber-800 dark:text-amber-300">
            ⚠️ Al confirmar, las cantidades se guardarán en la base de datos de administración y se reiniciará la lista de listos y Valery de este depósito para una nueva jornada.
          </div>
        </div>

        <div class="p-6 bg-gray-50 dark:bg-gray-900 border-t border-gray-100 dark:border-gray-700 flex flex-col sm:flex-row gap-3">
          <button id="confirm-submit-session-btn" class="flex-1 py-3.5 bg-gradient-to-r from-emerald-600 via-teal-700 to-indigo-700 hover:from-emerald-700 hover:to-indigo-800 text-white font-bold rounded-2xl transition-all shadow-lg shadow-emerald-500/25 flex items-center justify-center space-x-2">
            <span>✅</span>
            <span>Confirmar y Enviar</span>
          </button>
          <button class="modal-close-btn px-6 py-3.5 bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-200 font-bold rounded-2xl hover:bg-gray-300 transition-colors">
            Cancelar
          </button>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    modal.querySelectorAll('.modal-close-btn').forEach(b => b.addEventListener('click', () => modal.remove()));

    modal.querySelector('#confirm-submit-session-btn').addEventListener('click', async () => {
      const btn = modal.querySelector('#confirm-submit-session-btn');
      btn.disabled = true;
      btn.innerHTML = '<span class="loading-spinner"></span> Registrando pedido...';

      const notas = modal.querySelector('#session-notes-input').value;
      try {
        const res = await submitInventorySession(currentDep, notas);
        modal.remove();

        if (res && res.success) {
          showSuccessModal(res.folio, currentDep, totalPiezas, res.sessionData, res.cloudSaved);
        } else {
          alert('Aviso al enviar cantidades: ' + (res ? res.message : 'Error desconocido'));
        }
      } catch (submitErr) {
        console.error('[INV-SUBMIT] Error procesando pedido:', submitErr);
        modal.remove();
        alert('✅ Pedido guardado localmente en este dispositivo.\nSe sincronizará con la base de datos automáticamente.');
        currentActiveTab = 'sent';
        renderInventoryViews();
      }
    });
  }

  function showSuccessModal(folio, deposito, totalPiezas, sessionData, cloudSaved = true) {
    const modal = document.createElement('div');
    modal.className = 'fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50 p-4';
    modal.innerHTML = `
      <div class="bg-white dark:bg-gray-800 rounded-3xl max-w-md w-full shadow-2xl p-6 text-center space-y-4 animate-fade-in border border-emerald-500/30">
        <div class="w-20 h-20 bg-emerald-100 text-emerald-600 rounded-full flex items-center justify-center text-4xl mx-auto shadow-inner">
          🎉
        </div>
        <h3 class="text-2xl font-black text-gray-800 dark:text-white">¡Conteo Registrado Exitosamente!</h3>
        <p class="text-sm text-gray-500">
          Se guardó el pedido de inventario para <strong>Depósito ${deposito}</strong> con un total de <strong>${totalPiezas} piezas</strong>.
        </p>
        <div class="p-3 bg-gray-50 dark:bg-gray-700 rounded-xl font-mono text-xs font-bold text-gray-700 dark:text-gray-300">
          Folio: ${folio}
        </div>
        ${cloudSaved === false ? `
          <div class="p-2.5 bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-700 rounded-xl text-xs text-amber-800 dark:text-amber-200 font-semibold text-left flex items-center space-x-2">
            <span class="text-lg">📶</span>
            <span><strong>WiFi inestable en depósito:</strong> El pedido está respaldado con total seguridad en este dispositivo y se subirá a la nube automáticamente cuando vuelva la señal.</span>
          </div>
        ` : `
          <div class="p-2 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-700 rounded-xl text-xs text-emerald-800 dark:text-emerald-200 font-semibold">
            ☁️ <strong>Sincronizado en la nube:</strong> Ya visible en el panel de auditoría.
          </div>
        `}
        <div class="flex flex-col gap-2 pt-2">
          <button id="download-session-excel-btn" class="w-full py-3 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-xl transition-all shadow flex items-center justify-center space-x-2">
            <span>📥</span>
            <span>Descargar Comprobante en Excel</span>
          </button>
          <button id="close-success-btn" class="w-full py-3 bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 font-bold rounded-xl hover:bg-gray-200 transition-colors">
            Aceptar y Continuar
          </button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    modal.querySelector('#close-success-btn').addEventListener('click', () => modal.remove());
    modal.querySelector('#download-session-excel-btn').addEventListener('click', () => {
      exportSingleSessionExcel(sessionData);
      modal.remove();
    });
  }

  // ============================================================
  // ADMIN: PANEL DE AUDITORÍA Y HISTORIAL DE CONTEOS
  // ============================================================

  // Auto-recupera pedidos guardados localmente que no hayan subido a Supabase
  async function syncLocalSessionsToCloud(localSessions, cloudSessions, clients) {
    if (!localSessions || localSessions.length === 0 || !clients || clients.length === 0) return;
    const cloudFolios = new Set((cloudSessions || []).map(s => s.folio));
    const missingInCloud = localSessions.filter(s => s && s.folio && !cloudFolios.has(s.folio));

    if (missingInCloud.length > 0) {
      console.log('[INV-RECOVER] 🔄 Auto-recuperando ' + missingInCloud.length + ' pedido(s) pendientes hacia Supabase...');
      for (const s of missingInCloud) {
        const payload = {
          folio: s.folio,
          user_id: s.user_id,
          user_name: s.user_name,
          user_username: s.user_username,
          deposito: s.deposito,
          total_items: s.total_items,
          total_piezas: s.total_piezas,
          total_valor_gmayor: s.total_valor_gmayor,
          diferencia_total: s.diferencia_total,
          items: s.items,
          notas: s.notas,
          estado: s.estado || 'enviado',
          fecha: s.fecha || getLocalDateStr(s.created_at || new Date()),
          hora: s.hora || ''
        };
        for (const client of clients) {
          try {
            const { error } = await client.from('inventory_count_sessions').insert([payload]);
            if (!error) {
              console.log('[INV-RECOVER] ✅ Pedido recuperado exitosamente en Supabase: ' + s.folio);
            }
          } catch (e) {}
        }
      }
    }
  }

  async function fetchAllInventorySessions() {
    let cloudSessions = [];
    const localSessions = getLocalSessionsBackup();
    const clients = getActiveSupabaseClients();

    for (const client of clients) {
      try {
        const { data, error } = await client
          .from('inventory_count_sessions')
          .select('*')
          .order('created_at', { ascending: false });

        if (!error && data && data.length > 0) {
          cloudSessions = cloudSessions.concat(data);
        }
      } catch (err) {
        console.warn('[INV-AUDIT] Aviso cargando sesiones de Supabase:', err);
      }
    }

    // Auto-recuperar hacia la nube cualquier pedido que solo exista localmente
    syncLocalSessionsToCloud(localSessions, cloudSessions, clients).catch(() => {});

    const combinedMap = new Map();
    localSessions.forEach(s => { if (s.folio) combinedMap.set(s.folio, s); });
    cloudSessions.forEach(s => { if (s.folio) combinedMap.set(s.folio, s); });

    cachedSessions = Array.from(combinedMap.values());
    cachedSessions.sort((a, b) => new Date(b.created_at || b.fecha) - new Date(a.created_at || a.fecha));
    return cachedSessions;
  }

  async function showInventoryAuditModal() {
    const existing = document.getElementById('inventory-audit-modal');
    if (existing) existing.remove();

    const modal = document.createElement('div');
    modal.id = 'inventory-audit-modal';
    modal.className = 'fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center z-50 p-2 sm:p-4';
    modal.innerHTML = `
      <div class="bg-white dark:bg-gray-900 rounded-3xl max-w-6xl w-full h-[90vh] shadow-2xl overflow-hidden flex flex-col border border-gray-100 dark:border-gray-800">
        <!-- Encabezado -->
        <div class="bg-gradient-to-r from-teal-700 via-emerald-700 to-teal-800 p-5 sm:p-6 text-white flex justify-between items-center flex-shrink-0">
          <div class="flex items-center space-x-3">
            <div class="w-12 h-12 rounded-2xl bg-white/20 flex items-center justify-center text-2xl shadow-inner">
              📋
            </div>
            <div>
              <h2 class="text-xl sm:text-2xl font-black">Auditoría de Conteos y Pedidos de Inventario</h2>
              <p class="text-xs text-teal-100">Filtra por día, fecha, mes, depósito y usuario. Descarga en Excel.</p>
            </div>
          </div>
          <div class="flex items-center space-x-2">
            <button id="refresh-audit-sessions-btn" class="px-3.5 py-2 bg-teal-800/80 hover:bg-teal-700 text-white rounded-xl font-bold text-xs sm:text-sm shadow transition-all flex items-center space-x-1.5" title="Recargar pedidos desde la nube">
              <span>🔄</span>
              <span>Actualizar</span>
            </button>
            <button id="export-all-audit-excel-btn" class="px-4 py-2 bg-white text-teal-800 hover:bg-teal-50 rounded-xl font-bold text-xs sm:text-sm shadow transition-all flex items-center space-x-1.5">
              <span>📥</span>
              <span>Exportar Excel</span>
            </button>
            <button class="modal-close-btn text-white/80 hover:text-white hover:bg-white/20 rounded-xl p-2 transition-colors">✕</button>
          </div>
        </div>

        <!-- Barra de Filtros Multifunción -->
        <div class="p-4 sm:p-5 bg-gray-50 dark:bg-gray-800/80 border-b border-gray-200 dark:border-gray-700 flex-shrink-0 space-y-3">
          <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            <div>
              <label class="block text-[11px] font-bold text-gray-500 uppercase mb-1">Fecha Desde:</label>
              <input type="date" id="audit-filter-date-from" class="w-full px-3 py-2 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-xl text-xs font-semibold">
            </div>

            <div>
              <label class="block text-[11px] font-bold text-gray-500 uppercase mb-1">Fecha Hasta:</label>
              <input type="date" id="audit-filter-date-to" class="w-full px-3 py-2 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-xl text-xs font-semibold">
            </div>

            <div>
              <label class="block text-[11px] font-bold text-gray-500 uppercase mb-1">Depósito:</label>
              <select id="audit-filter-deposit" class="w-full px-3 py-2 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-xl text-xs font-bold text-gray-700 dark:text-gray-200">
                <option value="ALL">Todos los Depósitos</option>
                <option value="A">Depósito A</option>
                <option value="B">Depósito B</option>
                <option value="C">Depósito C</option>
                <option value="D">Depósito D</option>
                <option value="E">Depósito E</option>
                <option value="PLANTA BAJA">Planta Baja</option>
                <option value="PISO VENTA">Piso Venta</option>
              </select>
            </div>

            <div>
              <label class="block text-[11px] font-bold text-gray-500 uppercase mb-1">Usuario / Inventarista:</label>
              <select id="audit-filter-user" class="w-full px-3 py-2 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-xl text-xs font-bold text-gray-700 dark:text-gray-200">
                <option value="ALL">Todos los Usuarios</option>
              </select>
            </div>

            <div>
              <label class="block text-[11px] font-bold text-gray-500 uppercase mb-1">Buscar (Folio / Producto):</label>
              <input type="text" id="audit-filter-search" placeholder="🔍 Código, nombre, folio..." class="w-full px-3 py-2 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-xl text-xs">
            </div>
          </div>

          <!-- Botones Rápidos de Fecha -->
          <div class="flex flex-wrap items-center gap-2 pt-1 text-xs">
            <span class="text-gray-400 font-bold uppercase text-[10px]">Rango rápido:</span>
            <button class="quick-date-btn px-2.5 py-1 bg-teal-600 text-white rounded-lg border font-bold" data-range="today">Hoy</button>
            <button class="quick-date-btn px-2.5 py-1 bg-white dark:bg-gray-700 rounded-lg border text-gray-600 dark:text-gray-300 hover:bg-teal-50 font-semibold" data-range="yesterday">Ayer</button>
            <button class="quick-date-btn px-2.5 py-1 bg-white dark:bg-gray-700 rounded-lg border text-gray-600 dark:text-gray-300 hover:bg-teal-50 font-semibold" data-range="week">Esta Semana</button>
            <button class="quick-date-btn px-2.5 py-1 bg-white dark:bg-gray-700 rounded-lg border text-gray-600 dark:text-gray-300 hover:bg-teal-50 font-semibold" data-range="month">Este Mes</button>
            <button class="quick-date-btn px-2.5 py-1 bg-white dark:bg-gray-700 rounded-lg border text-gray-600 dark:text-gray-300 hover:bg-teal-50 font-semibold" data-range="all">Histórico Completo</button>
          </div>
        </div>

        <!-- Tarjetas de Métricas Resumen -->
        <div class="px-5 py-3 bg-white dark:bg-gray-900 grid grid-cols-2 sm:grid-cols-4 gap-3 border-b border-gray-100 dark:border-gray-800 flex-shrink-0" id="audit-kpis-container">
          <div class="p-3 bg-teal-50 dark:bg-teal-950/40 border border-teal-200 dark:border-teal-800 rounded-xl">
            <p class="text-[10px] font-bold text-teal-700 dark:text-teal-400 uppercase">Sesiones / Pedidos</p>
            <p class="text-xl font-black text-teal-900 dark:text-teal-200" id="kpi-sessions-count">0</p>
          </div>
          <div class="p-3 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 rounded-xl">
            <p class="text-[10px] font-bold text-blue-700 dark:text-blue-400 uppercase">Total Piezas Contadas</p>
            <p class="text-xl font-black text-blue-900 dark:text-blue-200" id="kpi-pieces-count">0</p>
          </div>
          <div class="p-3 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded-xl">
            <p class="text-[10px] font-bold text-amber-700 dark:text-amber-400 uppercase">Diferencia Total</p>
            <p class="text-xl font-black text-amber-900 dark:text-amber-200" id="kpi-diff-count">0</p>
          </div>
          <div class="p-3 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-xl">
            <p class="text-[10px] font-bold text-emerald-700 dark:text-emerald-400 uppercase">Total Valor G.Mayor</p>
            <p class="text-xl font-black text-emerald-900 dark:text-emerald-200" id="kpi-value-count">$0.00</p>
          </div>
        </div>

        <!-- Listado de Sesiones con Scroll -->
        <div class="flex-1 overflow-y-auto p-4 sm:p-6" id="audit-sessions-table-container">
          <div class="text-center py-12"><div class="loading-spinner mx-auto"></div><p class="text-xs text-gray-500 mt-2">Cargando registros...</p></div>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    modal.querySelectorAll('.modal-close-btn').forEach(b => b.addEventListener('click', () => modal.remove()));

    let allSessions = await fetchAllInventorySessions();

    const userSelect = modal.querySelector('#audit-filter-user');
    const uniqueUsers = Array.from(new Set(allSessions.map(s => s.user_name || s.user_username).filter(Boolean)));
    uniqueUsers.forEach(u => {
      const opt = document.createElement('option');
      opt.value = u;
      opt.textContent = u;
      userSelect.appendChild(opt);
    });

    const dateFromInput = modal.querySelector('#audit-filter-date-from');
    const dateToInput = modal.querySelector('#audit-filter-date-to');
    const depositSelect = modal.querySelector('#audit-filter-deposit');
    const searchInput = modal.querySelector('#audit-filter-search');

    // Por defecto, pre-seleccionar "Hoy" en fecha local para ver inmediatamente los pedidos del día
    const todayStr = getLocalDateStr(new Date());
    dateFromInput.value = todayStr;
    dateToInput.value = todayStr;

    function applyAuditFilters() {
      const dateFrom = dateFromInput.value;
      const dateTo = dateToInput.value;
      const selectedDep = depositSelect.value;
      const selectedUser = userSelect.value;
      const query = (searchInput.value || '').toLowerCase().trim();

      const filtered = allSessions.filter(s => {
        let sFecha = '';
        if (s.fecha && /^\d{4}-\d{2}-\d{2}$/.test(s.fecha)) {
          sFecha = s.fecha;
        } else if (s.created_at) {
          sFecha = getLocalDateStr(s.created_at);
        } else if (s.fecha) {
          sFecha = getLocalDateStr(s.fecha);
        }

        if (dateFrom && sFecha < dateFrom) return false;
        if (dateTo && sFecha > dateTo) return false;
        if (selectedDep !== 'ALL' && s.deposito !== selectedDep) return false;
        if (selectedUser !== 'ALL') {
          const userName = s.user_name || s.user_username || '';
          if (userName !== selectedUser) return false;
        }
        if (query) {
          const inFolio = (s.folio || '').toLowerCase().includes(query);
          const inUser = (s.user_name || '').toLowerCase().includes(query) || (s.user_username || '').toLowerCase().includes(query);
          const inNotes = (s.notas || '').toLowerCase().includes(query);
          const inItems = (s.items || []).some(it =>
            (it.codigo || '').toLowerCase().includes(query) ||
            (it.descripcion || '').toLowerCase().includes(query)
          );
          if (!inFolio && !inUser && !inNotes && !inItems) return false;
        }
        return true;
      });

      renderAuditSessionsTable(filtered);
    }

    modal.querySelectorAll('.quick-date-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const range = btn.dataset.range;
        const today = new Date();
        const formatDate = (d) => getLocalDateStr(d);

        // Actualizar visualmente botón activo
        modal.querySelectorAll('.quick-date-btn').forEach(b => {
          b.classList.remove('bg-teal-600', 'text-white', 'font-bold');
          b.classList.add('bg-white', 'dark:bg-gray-700', 'text-gray-600', 'dark:text-gray-300');
        });
        btn.classList.add('bg-teal-600', 'text-white', 'font-bold');
        btn.classList.remove('bg-white', 'dark:bg-gray-700', 'text-gray-600', 'dark:text-gray-300');

        if (range === 'today') {
          dateFromInput.value = formatDate(today);
          dateToInput.value = formatDate(today);
        } else if (range === 'yesterday') {
          const yest = new Date(today);
          yest.setDate(yest.getDate() - 1);
          dateFromInput.value = formatDate(yest);
          dateToInput.value = formatDate(yest);
        } else if (range === 'week') {
          const start = new Date(today);
          start.setDate(today.getDate() - 7);
          dateFromInput.value = formatDate(start);
          dateToInput.value = formatDate(today);
        } else if (range === 'month') {
          const start = new Date(today.getFullYear(), today.getMonth(), 1);
          dateFromInput.value = formatDate(start);
          dateToInput.value = formatDate(today);
        } else if (range === 'all') {
          dateFromInput.value = '';
          dateToInput.value = '';
        }
        applyAuditFilters();
      });
    });

    dateFromInput.addEventListener('change', applyAuditFilters);
    dateToInput.addEventListener('change', applyAuditFilters);
    depositSelect.addEventListener('change', applyAuditFilters);
    userSelect.addEventListener('change', applyAuditFilters);
    searchInput.addEventListener('input', applyAuditFilters);

    // Botón para refrescar pedidos en vivo sin cerrar el modal
    modal.querySelector('#refresh-audit-sessions-btn')?.addEventListener('click', async () => {
      const btn = modal.querySelector('#refresh-audit-sessions-btn');
      btn.disabled = true;
      btn.innerHTML = '<span>⏳</span><span>Cargando...</span>';
      allSessions = await fetchAllInventorySessions();
      btn.disabled = false;
      btn.innerHTML = '<span>🔄</span><span>Actualizar</span>';
      applyAuditFilters();
    });

    modal.querySelector('#export-all-audit-excel-btn').addEventListener('click', () => {
      const dateFrom = dateFromInput.value;
      const dateTo = dateToInput.value;
      const selectedDep = depositSelect.value;
      const selectedUser = userSelect.value;
      const query = (searchInput.value || '').toLowerCase().trim();

      const filtered = allSessions.filter(s => {
        let sFecha = '';
        if (s.fecha && /^\d{4}-\d{2}-\d{2}$/.test(s.fecha)) {
          sFecha = s.fecha;
        } else if (s.created_at) {
          sFecha = getLocalDateStr(s.created_at);
        } else if (s.fecha) {
          sFecha = getLocalDateStr(s.fecha);
        }
        if (dateFrom && sFecha < dateFrom) return false;
        if (dateTo && sFecha > dateTo) return false;
        if (selectedDep !== 'ALL' && s.deposito !== selectedDep) return false;
        if (selectedUser !== 'ALL' && (s.user_name || s.user_username) !== selectedUser) return false;
        if (query) {
          const inFolio = (s.folio || '').toLowerCase().includes(query);
          const inUser = (s.user_name || '').toLowerCase().includes(query);
          const inItems = (s.items || []).some(it => (it.codigo || '').toLowerCase().includes(query) || (it.descripcion || '').toLowerCase().includes(query));
          if (!inFolio && !inUser && !inItems) return false;
        }
        return true;
      });

      exportMultipleSessionsExcel(filtered);
    });

    applyAuditFilters();
  }

  function renderAuditSessionsTable(sessions) {
    const container = document.getElementById('audit-sessions-table-container');
    if (!container) return;

    const totalSessions = sessions.length;
    const totalPieces = sessions.reduce((acc, s) => acc + (parseInt(s.total_piezas) || 0), 0);
    const totalDiff = sessions.reduce((acc, s) => acc + (parseInt(s.diferencia_total) || 0), 0);
    const totalVal = sessions.reduce((acc, s) => acc + (parseFloat(s.total_valor_gmayor) || 0), 0);

    const kpiSessions = document.getElementById('kpi-sessions-count');
    const kpiPieces = document.getElementById('kpi-pieces-count');
    const kpiDiff = document.getElementById('kpi-diff-count');
    const kpiVal = document.getElementById('kpi-value-count');

    if (kpiSessions) kpiSessions.textContent = totalSessions;
    if (kpiPieces) kpiPieces.textContent = totalPieces;
    if (kpiDiff) kpiDiff.textContent = (totalDiff > 0 ? `+${totalDiff}` : totalDiff);
    if (kpiVal) kpiVal.textContent = `$${totalVal.toFixed(2)}`;

    if (sessions.length === 0) {
      container.innerHTML = `
        <div class="text-center py-16 text-gray-500 space-y-2">
          <p class="text-4xl">🔍</p>
          <p class="font-bold text-base">No se encontraron sesiones de conteo con esos filtros</p>
          <p class="text-xs">Prueba seleccionando otro rango de fechas o depósito.</p>
        </div>
      `;
      return;
    }

    container.innerHTML = `
      <div class="space-y-3">
        ${sessions.map(s => {
          const diff = s.diferencia_total || 0;
          let diffClass = 'bg-gray-100 text-gray-700';
          if (diff < 0) diffClass = 'bg-red-100 text-red-800';
          if (diff > 0) diffClass = 'bg-blue-100 text-blue-800';
          if (diff === 0) diffClass = 'bg-emerald-100 text-emerald-800';

          return `
            <div class="bg-white dark:bg-gray-800 rounded-2xl p-4 border border-gray-200 dark:border-gray-700 shadow-sm hover:shadow-md transition-all flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
              <div class="space-y-1 flex-1">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="font-mono font-bold text-xs bg-gray-100 dark:bg-gray-700 px-2.5 py-1 rounded-lg text-gray-800 dark:text-gray-200">${s.folio}</span>
                  <span class="font-bold text-xs bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-300 px-2.5 py-1 rounded-lg">Dep: ${s.deposito}</span>
                  <span class="text-xs text-gray-500">📅 ${s.fecha || ''} ${s.hora ? `• ⏰ ${s.hora}` : ''}</span>
                </div>
                <div class="text-sm font-semibold text-gray-700 dark:text-gray-300">
                  <span>👤 Realizado por: <strong>${s.user_name || 'Desconocido'}</strong> (@${s.user_username || 'inventario'})</span>
                </div>
                ${s.notas ? `<p class="text-xs text-gray-500 italic">💬 "${s.notas}"</p>` : ''}
              </div>

              <!-- Resumen Numérico -->
              <div class="flex flex-wrap items-center gap-4 self-stretch md:self-auto justify-between md:justify-end border-t md:border-t-0 pt-3 md:pt-0 border-gray-100 dark:border-gray-700">
                <div class="text-center md:text-right">
                  <span class="text-[10px] text-gray-400 font-bold uppercase block">Ítems / Piezas</span>
                  <span class="text-sm font-black text-gray-800 dark:text-white">${s.total_items} ítems / ${s.total_piezas} pzs</span>
                </div>

                <div class="text-center md:text-right">
                  <span class="text-[10px] text-gray-400 font-bold uppercase block">Diferencia</span>
                  <span class="text-xs font-bold px-2 py-0.5 rounded-md ${diffClass}">${diff > 0 ? `+${diff}` : diff} pzs</span>
                </div>

                <div class="text-center md:text-right">
                  <span class="text-[10px] text-gray-400 font-bold uppercase block">Total G.Mayor</span>
                  <span class="text-sm font-black text-emerald-600 dark:text-emerald-400 font-mono">$${(parseFloat(s.total_valor_gmayor) || 0).toFixed(2)}</span>
                </div>

                <!-- Botones de Acción -->
                <div class="flex items-center space-x-2">
                  <button class="btn-view-session-detail px-3 py-2 bg-blue-50 text-blue-700 hover:bg-blue-100 dark:bg-blue-900/30 dark:text-blue-300 rounded-xl font-bold text-xs transition-colors flex items-center space-x-1" data-folio="${s.folio}">
                    <span>👁️</span>
                    <span>Ver Detalle</span>
                  </button>
                  <button class="btn-export-session-excel p-2 bg-gray-100 text-gray-700 hover:bg-emerald-50 hover:text-emerald-700 dark:bg-gray-700 dark:text-gray-200 rounded-xl transition-colors" title="Exportar esta sesión a Excel" data-folio="${s.folio}">
                    📥
                  </button>
                </div>
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `;

    container.querySelectorAll('.btn-view-session-detail').forEach(btn => {
      btn.addEventListener('click', () => {
        const folio = btn.dataset.folio;
        const session = sessions.find(s => s.folio === folio);
        if (session) showSessionDetailModal(session);
      });
    });

    container.querySelectorAll('.btn-export-session-excel').forEach(btn => {
      btn.addEventListener('click', () => {
        const folio = btn.dataset.folio;
        const session = sessions.find(s => s.folio === folio);
        if (session) exportSingleSessionExcel(session);
      });
    });
  }

  function showSessionDetailModal(session) {
    const existing = document.getElementById('session-detail-modal');
    if (existing) existing.remove();

    const items = session.items || [];

    const modal = document.createElement('div');
    modal.id = 'session-detail-modal';
    modal.className = 'fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center z-50 p-2 sm:p-4';
    modal.innerHTML = `
      <div class="bg-white dark:bg-gray-900 rounded-3xl max-w-4xl w-full h-[85vh] shadow-2xl overflow-hidden flex flex-col border border-gray-200 dark:border-gray-700">
        <div class="p-5 bg-gradient-to-r from-gray-900 to-gray-800 text-white flex justify-between items-center">
          <div>
            <div class="flex items-center space-x-2">
              <span class="text-xs bg-blue-600 px-2.5 py-0.5 rounded-full font-bold">Depósito ${session.deposito}</span>
              <span class="font-mono text-xs text-gray-400 font-bold">${session.folio}</span>
            </div>
            <h3 class="text-xl font-black mt-1">Detalle de Conteo - ${session.user_name}</h3>
            <p class="text-xs text-gray-400">${session.fecha} ${session.hora || ''}</p>
          </div>
          <div class="flex items-center space-x-2">
            <button id="export-this-modal-excel-btn" class="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-xl shadow transition-colors flex items-center space-x-1">
              <span>📥</span>
              <span>Exportar Excel</span>
            </button>
            <button class="modal-close-btn text-white/80 hover:text-white p-2 text-xl font-bold">✕</button>
          </div>
        </div>

        <div class="flex-1 overflow-y-auto p-4 sm:p-6">
          <div class="overflow-x-auto">
            <table class="w-full text-left text-xs border-collapse">
              <thead>
                <tr class="bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 font-bold uppercase border-b border-gray-200 dark:border-gray-700">
                  <th class="p-3">Código</th>
                  <th class="p-3">Descripción</th>
                  <th class="p-3 text-center">Modo</th>
                  <th class="p-3 text-center">Stock Sist.</th>
                  <th class="p-3 text-center">Conteo Físico</th>
                  <th class="p-3 text-center">Diferencia</th>
                  <th class="p-3 text-right">Precio G.Mayor</th>
                  <th class="p-3 text-right">Total $</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-gray-100 dark:divide-gray-800">
                ${items.map(it => {
                  const diff = it.diferencia || 0;
                  let diffColor = 'text-gray-700';
                  if (diff < 0) diffColor = 'text-red-600 font-bold';
                  if (diff > 0) diffColor = 'text-blue-600 font-bold';
                  if (diff === 0) diffColor = 'text-emerald-600 font-bold';

                  const isValery = it.modo === 'valery';

                  return `
                    <tr class="hover:bg-gray-50 dark:hover:bg-gray-800/50">
                      <td class="p-3 font-mono font-bold text-gray-800 dark:text-gray-200">${it.codigo}</td>
                      <td class="p-3 font-medium text-gray-700 dark:text-gray-300 max-w-xs truncate">${it.descripcion}</td>
                      <td class="p-3 text-center">
                        ${isValery 
                          ? '<span class="px-2 py-0.5 bg-purple-100 text-purple-800 dark:bg-purple-900/50 dark:text-purple-300 font-black rounded text-[10px]">⚡ VALERY</span>' 
                          : '<span class="px-2 py-0.5 bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-300 font-bold rounded text-[10px]">NORMAL</span>'}
                      </td>
                      <td class="p-3 text-center font-bold text-gray-500">${it.stock_sistema || 0}</td>
                      <td class="p-3 text-center font-bold text-blue-600 text-sm">${it.cantidad_fisica || 0}</td>
                      <td class="p-3 text-center ${diffColor}">${diff > 0 ? `+${diff}` : diff}</td>
                      <td class="p-3 text-right font-mono">$${(parseFloat(it.precio_gmayor) || 0).toFixed(2)}</td>
                      <td class="p-3 text-right font-mono font-bold text-emerald-600">$${(parseFloat(it.subtotal_gmayor) || 0).toFixed(2)}</td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    modal.querySelectorAll('.modal-close-btn').forEach(b => b.addEventListener('click', () => modal.remove()));
    modal.querySelector('#export-this-modal-excel-btn').addEventListener('click', () => {
      exportSingleSessionExcel(session);
    });
  }

  // ============================================================
  // EXPORTACIÓN A EXCEL (SHEETJS / XLSX)
  // ============================================================

  function exportSingleSessionExcel(session) {
    if (!window.XLSX) {
      alert('Error: Librería de Excel no cargada.');
      return;
    }

    const items = session.items || [];
    const rows = items.map(it => {
      const diff = it.diferencia || 0;
      let estadoDiff = 'EXACTO';
      if (diff < 0) estadoDiff = `FALTANTE (${Math.abs(diff)})`;
      if (diff > 0) estadoDiff = `SOBRANTE (+${diff})`;

      return {
        'Folio': session.folio,
        'Fecha': session.fecha,
        'Hora': session.hora || '',
        'Usuario': session.user_name,
        'Username': session.user_username,
        'Depósito': session.deposito,
        'Modo / Destino': (it.modo === 'valery' ? 'PASAR CANTIDAD VALERY' : 'CONTEO NORMAL / LISTO'),
        'Código Producto': it.codigo,
        'Descripción': it.descripcion,
        'Stock Sistema': it.stock_sistema || 0,
        'Conteo Físico': it.cantidad_fisica || 0,
        'Diferencia': diff,
        'Estado': estadoDiff,
        'Precio G.Mayor ($)': parseFloat(it.precio_gmayor) || 0,
        'Total Valor ($)': parseFloat(it.subtotal_gmayor) || 0
      };
    });

    const ws = window.XLSX.utils.json_to_sheet(rows);
    const wb = window.XLSX.utils.book_new();
    window.XLSX.utils.book_append_sheet(wb, ws, "Conteo Físico");

    const fileName = `Conteo_${session.deposito}_${session.folio}.xlsx`;
    window.XLSX.writeFile(wb, fileName);
  }

  function exportMultipleSessionsExcel(sessions) {
    if (!window.XLSX) {
      alert('Error: Librería de Excel no cargada.');
      return;
    }

    if (!sessions || sessions.length === 0) {
      alert('No hay datos filtrados para exportar.');
      return;
    }

    const detailedRows = [];
    const summaryRows = [];

    sessions.forEach(s => {
      summaryRows.push({
        'Folio': s.folio,
        'Fecha': s.fecha,
        'Hora': s.hora || '',
        'Usuario': s.user_name,
        'Username': s.user_username,
        'Depósito': s.deposito,
        'Total Ítems': s.total_items,
        'Ítems Normal': s.total_ready_items || (s.items ? s.items.filter(it => it.modo !== 'valery').length : 0),
        'Ítems Valery': s.total_valery_items || (s.items ? s.items.filter(it => it.modo === 'valery').length : 0),
        'Total Piezas': s.total_piezas,
        'Diferencia Total': s.diferencia_total,
        'Total Valor G.Mayor ($)': parseFloat(s.total_valor_gmayor) || 0,
        'Notas': s.notas || ''
      });

      (s.items || []).forEach(it => {
        const diff = it.diferencia || 0;
        let estadoDiff = 'EXACTO';
        if (diff < 0) estadoDiff = `FALTANTE (${Math.abs(diff)})`;
        if (diff > 0) estadoDiff = `SOBRANTE (+${diff})`;

        detailedRows.push({
          'Folio': s.folio,
          'Fecha': s.fecha,
          'Hora': s.hora || '',
          'Usuario': s.user_name,
          'Username': s.user_username,
          'Depósito': s.deposito,
          'Modo / Destino': (it.modo === 'valery' ? 'PASAR CANTIDAD VALERY' : 'CONTEO NORMAL / LISTO'),
          'Código': it.codigo,
          'Descripción': it.descripcion,
          'Stock Sistema': it.stock_sistema || 0,
          'Conteo Físico': it.cantidad_fisica || 0,
          'Diferencia': diff,
          'Estado Diferencia': estadoDiff,
          'Precio G.Mayor ($)': parseFloat(it.precio_gmayor) || 0,
          'Total Valor ($)': parseFloat(it.subtotal_gmayor) || 0
        });
      });
    });

    const wb = window.XLSX.utils.book_new();

    const wsDetailed = window.XLSX.utils.json_to_sheet(detailedRows);
    window.XLSX.utils.book_append_sheet(wb, wsDetailed, "Detalle Productos");

    const wsSummary = window.XLSX.utils.json_to_sheet(summaryRows);
    window.XLSX.utils.book_append_sheet(wb, wsSummary, "Resumen Sesiones");

    const nowStr = new Date().toISOString().split('T')[0];
    const fileName = `Reporte_Auditoria_Inventario_${nowStr}.xlsx`;
    window.XLSX.writeFile(wb, fileName);
  }

  // ============================================================
  // MÉTODOS PÚBLICOS DE NAVEGACIÓN
  // ============================================================
  async function switchToReadyTab(dep) {
    if (dep) {
      window.currentDepartment = `inv_${dep}`;
      document.querySelectorAll('.dept-button, .sidebar-dept-btn').forEach(btn => {
        btn.classList.remove('active');
        if (btn.dataset.dept === `inv_${dep}`) {
          btn.classList.add('active');
        }
      });
    }
    currentActiveTab = 'ready';
    renderInventoryViews();
    try {
      await loadInventoryFilterConfig();
      renderInventoryViews();
    } catch (e) {}
  }

  async function switchToPendingTab(dep) {
    if (dep) {
      window.currentDepartment = `inv_${dep}`;
      document.querySelectorAll('.dept-button, .sidebar-dept-btn').forEach(btn => {
        btn.classList.remove('active');
        if (btn.dataset.dept === `inv_${dep}`) {
          btn.classList.add('active');
        }
      });
    }
    currentActiveTab = 'pending';
    renderInventoryViews();
    try {
      await loadInventoryFilterConfig();
      renderInventoryViews();
    } catch (e) {}
  }

  async function switchToValeryTab(dep) {
    if (dep) {
      window.currentDepartment = `inv_${dep}`;
      document.querySelectorAll('.dept-button, .sidebar-dept-btn').forEach(btn => {
        btn.classList.remove('active');
        if (btn.dataset.dept === `inv_${dep}`) {
          btn.classList.add('active');
        }
      });
    }
    currentActiveTab = 'valery';
    renderInventoryViews();
    try {
      await loadInventoryFilterConfig();
      renderInventoryViews();
    } catch (e) {}
  }

  async function switchToSentTab(dep) {
    if (dep) {
      window.currentDepartment = `inv_${dep}`;
      document.querySelectorAll('.dept-button, .sidebar-dept-btn').forEach(btn => {
        btn.classList.remove('active');
        if (btn.dataset.dept === `inv_${dep}`) {
          btn.classList.add('active');
        }
      });
    }
    currentActiveTab = 'sent';
    renderInventoryViews();
    try {
      await loadInventoryFilterConfig();
      renderInventoryViews();
    } catch (e) {}
  }

  // ============================================================
  // SINCRONIZACIÓN MULTI-DISPOSITIVO EN TIEMPO REAL / FONDO
  // ============================================================
  let multiDeviceSyncInitialized = false;
  function initMultiDeviceSync() {
    if (multiDeviceSyncInitialized) return;
    multiDeviceSyncInitialized = true;
    const clients = getActiveSupabaseClients();

    // Auto-recuperar hacia la nube cualquier pedido que solo exista localmente
    const trySyncOfflineSessions = async () => {
      try {
        const local = getLocalSessionsBackup();
        if (local && local.length > 0) {
          await syncLocalSessionsToCloud(local, [], clients);
        }
      } catch (e) {}
    };

    trySyncOfflineSessions().catch(() => {});

    // Sincronizar automáticamente en cuanto el dispositivo recupere señal WiFi
    window.addEventListener('online', () => {
      console.log('[INV-SYNC] 📶 Señal WiFi detectada. Sincronizando datos pendientes con la nube...');
      trySyncOfflineSessions().catch(() => {});
      scheduleCloudSync(300);
    });

    clients.forEach((client, idx) => {
      try {
        if (client && typeof client.channel === 'function') {
          client
            .channel(`inventory_sync_realtime_${idx}`)
            .on('postgres_changes', { event: '*', schema: 'public', table: 'inventory_config' }, async (payload) => {
              // Si el usuario acaba de contar o editar localmente hace menos de 10s, ignorar broadcast para no sobreescribir
              if (Date.now() - lastLocalMutationTime < 10000) return;
              console.log('[INV-SYNC] ⚡ Cambio en tiempo real detectado desde otro dispositivo:', payload);
              await withTimeout(loadInventoryFilterConfig(), 10000);
              updateInventoryHeaderCounters();
              if (window.currentUserRole === 'inventario') {
                renderInventoryViews();
                if (window.renderDepartments) window.renderDepartments();
              }
            })
            .subscribe((status) => {
              console.log(`[INV-SYNC] Canal realtime #${idx} estado:`, status);
            });
        }
      } catch (subErr) {
        console.warn('[INV-SYNC] No se pudo inicializar canal realtime:', subErr);
      }
    });

    // Polling inteligente cada 6 segundos con protección de datos locales
    setInterval(async () => {
      if (document.hidden) return; // Ahorrar datos y batería si la pestaña está en segundo plano
      if (window.currentUserRole !== 'inventario' && window.currentUserRole !== 'admin') return;

      // Si el usuario acaba de hacer un conteo o edición en los últimos 10 segundos, NO sobreescribir con datos viejos de nube
      if (Date.now() - lastLocalMutationTime < 10000) {
        if (hasPendingCloudSync && !isCloudSyncInProgress) {
          scheduleCloudSync(100);
        }
        return;
      }

      try {
        trySyncOfflineSessions().catch(() => {});

        const getFilterSnapshot = (cfg) => JSON.stringify({
          active: cfg.active,
          minPrice: cfg.minPrice,
          maxPrice: cfg.maxPrice,
          minStock: cfg.minStock,
          maxStock: cfg.maxStock,
          minTotalValue: cfg.minTotalValue,
          sortByPrice: cfg.sortByPrice,
          productLimit: cfg.productLimit,
          deposits: cfg.deposits
        });

        const prevFilters = getFilterSnapshot(currentFilterConfig);
        const prevV = JSON.stringify(currentFilterConfig.valeryProducts || {});
        const prevR = JSON.stringify(currentFilterConfig.readyProducts || {});
        const prevS = JSON.stringify(currentFilterConfig.sentProducts || {});
        
        await withTimeout(loadInventoryFilterConfig(), 10000);

        const newFilters = getFilterSnapshot(currentFilterConfig);
        const newV = JSON.stringify(currentFilterConfig.valeryProducts || {});
        const newR = JSON.stringify(currentFilterConfig.readyProducts || {});
        const newS = JSON.stringify(currentFilterConfig.sentProducts || {});

        if (prevFilters !== newFilters || prevV !== newV || prevR !== newR || prevS !== newS) {
          console.log('[INV-SYNC] 🔄 Sincronización en segundo plano: actualización recibida');
          updateInventoryHeaderCounters();
          if (window.currentUserRole === 'inventario' || (window.currentDepartment && String(window.currentDepartment).startsWith('inv_'))) {
            renderInventoryViews();
            if (window.renderDepartments) window.renderDepartments();
          }
        }
      } catch (pollErr) {
        // Silenciar fallos de red esporádicos en depósitos con poca señal
      }
    }, 6000);
  }

  // ============================================================
  // EXPONER MÓDULO GLOBALMENTE
  // ============================================================
  window.SonimaxInventoryConteo = {
    loadConfig: loadInventoryFilterConfig,
    saveConfig: saveInventoryFilterConfig,
    getConfig: () => currentFilterConfig,
    isEligible: isProductEligibleForInventory,
    getCurrentDeposit: getCurrentDeposit,
    getReadyProducts: getReadyProductsForDeposit,
    getValeryProducts: getValeryProductsForDeposit,
    getPendingProducts: getPendingProductsForDeposit,
    getSentProducts: getSentProductsForDeposit,
    markAsReady: markProductAsReady,
    markAsValery: markProductAsValery,
    unmarkReady: unmarkProductReady,
    unmarkValery: unmarkProductValery,
    transferValeryToReady: transferValeryToReady,
    transferReadyToValery: transferReadyToValery,
    showFilterModal: showInventoryFilterModal,
    showAuditModal: showInventoryAuditModal,
    updateHeaderCounters: updateInventoryHeaderCounters,
    renderViews: renderInventoryViews,
    submitSession: submitInventorySession,
    switchToReadyTab: switchToReadyTab,
    switchToPendingTab: switchToPendingTab,
    switchToValeryTab: switchToValeryTab,
    switchToSentTab: switchToSentTab,
    exportValeryExcel: exportValeryExcel,
    openSubmitModal: (dep) => {
      const currentDep = (dep || getCurrentDeposit()).trim().toUpperCase();
      showSubmitConfirmationModal(currentDep);
    }
  };

  // Carga inicial de configuración y activación de sincronización multi-dispositivo
  const refreshInventoryUIAfterConfigLoad = () => {
    try {
      updateInventoryHeaderCounters();
      if (typeof window.renderDepartments === 'function') {
        window.renderDepartments();
      }
      if (window.currentUserRole === 'inventario' || (window.currentDepartment && String(window.currentDepartment).startsWith('inv_'))) {
        renderInventoryViews();
      }
    } catch (e) {}
  };

  document.addEventListener('DOMContentLoaded', () => {
    loadInventoryFilterConfig().then(() => {
      refreshInventoryUIAfterConfigLoad();
      initMultiDeviceSync();
    });
  });

  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    setTimeout(() => {
      loadInventoryFilterConfig().then(() => {
        refreshInventoryUIAfterConfigLoad();
        initMultiDeviceSync();
      });
    }, 1500);
  }

})();
