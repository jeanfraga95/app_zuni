import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

const PAGE_SIZE = 24;
const TOKEN_KEY = 'vod_token';

function headers(token) {
  return token ? { Authorization: 'Bearer ' + token } : {};
}

const digitsOnly = (v) => String(v ?? '').replace(/\D/g, '');

function maskCpf(v) {
  const d = digitsOnly(v).slice(0, 11);
  return d
    .replace(/^(\d{3})(\d)/, '$1.$2')
    .replace(/^(\d{3})\.(\d{3})(\d)/, '$1.$2.$3')
    .replace(/\.(\d{3})(\d)$/, '.$1-$2');
}

function maskPhone(v) {
  const d = digitsOnly(v).slice(0, 11);
  if (d.length <= 10) {
    return d.replace(/^(\d{2})(\d)/, '($1) $2').replace(/(\d{4})(\d)$/, '$1-$2');
  }
  return d.replace(/^(\d{2})(\d)/, '($1) $2').replace(/^(\d{2}) (\d{5})(\d)/, '$1 $2-$3');
}

function remainingLabel(expiresAt) {
  if (!expiresAt) return 'sem data de expiração';
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return 'expirada';
  const days = Math.floor(ms / 86400000);
  const hours = Math.floor((ms % 86400000) / 3600000);
  if (days > 0) return `restam ${days} dia${days === 1 ? '' : 's'} e ${hours} hora${hours === 1 ? '' : 's'}`;
  if (hours > 0) return `restam ${hours} hora${hours === 1 ? '' : 's'}`;
  return 'restam menos de 1 hora';
}

function Card({ item, isSeries, cls = 'card', onOpen, lastLabel }) {
  const key = isSeries ? item.id : item.slug;
  if (!key) return null;
  return (
    <div className={cls} onClick={() => onOpen(item)}>
      <img
        src={item.poster || ''}
        loading="lazy"
        alt=""
        onError={(e) => { e.currentTarget.src = 'https://via.placeholder.com/130x195'; }}
      />
      <div className="t">{item.title}</div>
      {isSeries && <span className="badge">Série</span>}
      {lastLabel && <span className="watched-tag">{lastLabel}</span>}
    </div>
  );
}

const watchKey = (sid, season, episode) => String(sid) + '|' + season + '|' + episode;

function readLocalHistory(key) {
  try { return JSON.parse(localStorage.getItem(key) || '{}') || {}; }
  catch { return {}; }
}

function saveLocalHistory(key, data) {
  try { localStorage.setItem(key, JSON.stringify(data)); }
  catch { /* localStorage indisponível */ }
}

export default function App() {
  const initialResetToken = new URLSearchParams(window.location.search).get('reset_token') || '';
  const [token, setToken] = useState(() => localStorage.getItem(TOKEN_KEY) || '');
  const [user, setUser] = useState(null);
  const [kind, setKind] = useState('s');
  const [cat, setCat] = useState(null);
  const [cats, setCats] = useState([]);
  const [searchInput, setSearchInput] = useState('');
  const [query, setQuery] = useState('');
  const [items, setItems] = useState([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [trending, setTrending] = useState([]);
  const [modal, setModal] = useState(null);
  const [series, setSeries] = useState(null);
  const [player, setPlayer] = useState(null);
  const [authMode, setAuthMode] = useState(initialResetToken ? 'reset' : 'login');
  const [resetToken, setResetToken] = useState(initialResetToken);
  const [authMsg, setAuthMsg] = useState('');
  const [form, setForm] = useState({ name: '', email: '', pass: '' });
  const [subStatus, setSubStatus] = useState('');
  const [cpf, setCpf] = useState('');
  const [phone, setPhone] = useState('');
  const [pix, setPix] = useState('');
  const [subLoading, setSubLoading] = useState(false);
  const [subError, setSubError] = useState('');
  const [subNotice, setSubNotice] = useState('');
  const [subPrice, setSubPrice] = useState('');
  const [planNotice, setPlanNotice] = useState(null);
  const [ticket, setTicket] = useState({ subject: '', message: '' });
  const [ticketMsg, setTicketMsg] = useState('');
  const [adminUsers, setAdminUsers] = useState(null);
  const [adminMsg, setAdminMsg] = useState('');
  const [adminTab, setAdminTab] = useState('users');
  const [adminRefresh, setAdminRefresh] = useState(0);
  const [subscriptions, setSubscriptions] = useState([]);
  const [payments, setPayments] = useState([]);
  const [plan, setPlan] = useState({ price: '', name: '' });
  const [pwdFor, setPwdFor] = useState(null);
  const [pwdValue, setPwdValue] = useState('');
  const [tickets, setTickets] = useState([]);
  const [ticketFilter, setTicketFilter] = useState('open');
  const [replyFor, setReplyFor] = useState(null);
  const [replyText, setReplyText] = useState('');
  const [watched, setWatched] = useState(() => readLocalHistory('vod_watch_history:anon'));
  const [hideWatched, setHideWatched] = useState(false);
  const [hasPlan, setHasPlan] = useState(false);
  const [accessReady, setAccessReady] = useState(false);
  const [accessMsg, setAccessMsg] = useState('');
  const [playerError, setPlayerError] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);

  const historyKey = 'vod_watch_history:' + (user?.id ?? 'anon');

  const catsCache = useRef({});
  const pageCache = useRef({});
  const generation = useRef(0);
  const loadingRef = useRef(false);
  const sentinelRef = useRef(null);
  const catsRowRef = useRef(null);
  const trendRowRef = useRef(null);
  const videoRef = useRef(null);
  const pixTimer = useRef(null);
  const hadPlanRef = useRef(false);
  const adminLoaded = useRef({ payments: false, tickets: false });

  const isAdmin = !!(user && (user.is_admin === true || user.is_admin === 1 || String(user.is_admin) === 'true'));

  const refreshSubscription = useCallback(async () => {
    if (!token) return false;
    try {
      const r = await fetch('/api/subscription/status', { headers: headers(token) });
      if (!r.ok) return false;
      const d = await r.json();
      setHasPlan(!!d.active);
      setAccessReady(true);
      if (d.active && d.subscription?.expires_at) {
        setSubStatus('Assinatura ativa até ' + new Date(d.subscription.expires_at).toLocaleDateString('pt-BR') + ' · ' + remainingLabel(d.subscription.expires_at));
      }
      return !!d.active;
    } catch {
      return false;
    }
  }, [token]);

  useEffect(() => {
    if (!token) return;
    const check = () => { void refreshSubscription(); };
    const onVisibility = () => { if (!document.hidden) check(); };
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [token, refreshSubscription]);

  useEffect(() => {
    const t = setTimeout(() => setQuery(searchInput.trim()), 350);
    return () => clearTimeout(t);
  }, [searchInput]);

  /* ---------- auth ---------- */
  useEffect(() => {
    if (!token) {
      setUser(null);
      setHasPlan(false);
      setAccessReady(false);
      return;
    }
    let alive = true;
    setAccessReady(false);
    Promise.all([
      fetch('/api/auth/me', { headers: headers(token) }),
      fetch('/api/subscription/status', { headers: headers(token) }),
    ])
      .then(async ([rm, rs]) => {
        const [m, s] = await Promise.all([rm.json(), rs.json()]);
        if (!rm.ok) throw new Error('unauthorized');
        if (!alive) return;
        setUser(m.user || m);
        setHasPlan(!!s.active);
        setAccessReady(true);
      })
      .catch(() => {
        if (!alive) return;
        localStorage.removeItem(TOKEN_KEY);
        setToken('');
        setUser(null);
        setHasPlan(false);
        setAccessReady(false);
      });
    return () => { alive = false; };
  }, [token]);

  /* ---------- histórico de episódios assistidos ---------- */
  useEffect(() => {
    const local = readLocalHistory(historyKey);
    setWatched(local);
    if (!token) return;
    let alive = true;
    fetch('/api/watch-history', { headers: headers(token) })
      .then(async (r) => (r.ok ? (await r.json()).history || [] : []))
      .then((entries) => {
        if (!alive) return;
        setWatched(() => {
          const next = { ...local };
          for (const e of entries) {
            const k = watchKey(e.seriesId, e.season, e.episode);
            const t = Date.parse(e.watchedAt) || Date.now();
            if (!next[k] || next[k] < t) next[k] = t;
          }
          saveLocalHistory(historyKey, next);
          return next;
        });
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [token, user?.id, historyKey]);

  const markWatched = (sid, season, episode) => {
    if (!sid || !season || !episode) return;
    const key = watchKey(sid, season, episode);
    const now = Date.now();
    setWatched((prev) => {
      const next = { ...prev, [key]: now };
      saveLocalHistory(historyKey, next);
      return next;
    });
    if (token) {
      fetch('/api/watch-history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers(token) },
        body: JSON.stringify({ seriesId: sid, season, episode }),
      }).catch(() => {});
    }
  };

  const seriesHistory = useMemo(() => {
    const map = {};
    for (const [k, ts] of Object.entries(watched)) {
      const [sid, s, e] = k.split('|');
      if (!map[sid]) map[sid] = { last: null, bySeason: {} };
      const info = map[sid];
      if (!info.bySeason[s]) info.bySeason[s] = 0;
      info.bySeason[s] += 1;
      if (!info.last || ts > info.last.ts) info.last = { season: Number(s), episode: Number(e), ts };
    }
    return map;
  }, [watched]);

  const lastWatched = (sid) => seriesHistory[String(sid)]?.last || null;
  const isWatched = (sid, season, episode) => !!watched[watchKey(sid, season, episode)];
  const lastLabel = (sid) => {
    const last = lastWatched(sid);
    return last ? 'Visto T' + last.season + 'E' + last.episode : '';
  };
  const visibleEpisodes = (series?.episodes || []).filter(
    (e) => !hideWatched || !isWatched(series.id, series.seasonNumber, Number(e.episode)),
  );

  const submitAuth = async () => {
    setAuthMsg('');

    if (authMode === 'forgot') {
      if (!form.email.trim()) { setAuthMsg('Digite seu email.'); return; }
      try {
        const r = await fetch('/api/auth/forgot-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: form.email.trim() }),
        });
        const d = await r.json();
        setAuthMsg(d.message || (r.ok ? 'Se o email existir, um link será enviado.' : d.error || 'Erro ao enviar link.'));
      } catch {
        setAuthMsg('Erro ao enviar link.');
      }
      return;
    }

    if (authMode === 'reset') {
      if (!resetToken) { setAuthMsg('Link inválido. Solicite um novo link de recuperação.'); return; }
      if (!form.pass) { setAuthMsg('Digite a nova senha.'); return; }
      try {
        const r = await fetch('/api/auth/reset-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: resetToken, password: form.pass }),
        });
        const d = await r.json();
        if (!r.ok) { setAuthMsg(d.error || 'Link inválido ou expirado.'); return; }
        window.history.replaceState({}, '', window.location.pathname);
        setResetToken('');
        setForm((prev) => ({ ...prev, pass: '' }));
        setAuthMode('login');
        setAuthMsg((d.message || 'Senha redefinida.') + ' Faça login com a nova senha.');
      } catch {
        setAuthMsg('Erro ao redefinir senha.');
      }
      return;
    }

    const body = authMode === 'register'
      ? { name: form.name, email: form.email, password: form.pass }
      : { email: form.email, password: form.pass };
    try {
      const r = await fetch('/api/auth/' + (authMode === 'login' ? 'login' : 'register'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const d = await r.json();
      if (d.token) {
        localStorage.setItem(TOKEN_KEY, d.token);
        setToken(d.token);
        setUser(d.user || null);
        setModal(null);
      } else {
        setAuthMsg(d.message || d.error || (authMode === 'register' ? 'Cadastro realizado. Verifique seu email.' : 'Erro ao entrar'));
      }
    } catch {
      setAuthMsg('Erro ao entrar');
    }
  };

  const doLogout = () => {
    localStorage.removeItem(TOKEN_KEY);
    setToken('');
    setUser(null);
    setModal(null);
  };

  /* ---------- categorias ---------- */
  const loadCats = useCallback(async (k) => {
    if (catsCache.current[k]) { setCats(catsCache.current[k]); return; }
    try {
      const r = await fetch('/api/playlist/categorias?kind=' + k);
      const d = await r.json();
      catsCache.current[k] = d.categorias || [];
      setCats(catsCache.current[k]);
    } catch {
      catsCache.current[k] = [];
      setCats([]);
    }
  }, []);

  const buildUrl = useCallback((k, c, p, q) => {
    if (q) return '/api/search?q=' + encodeURIComponent(q);
    let url = k === 's' ? '/api/series' : '/api/videos?kind=m';
    url += (url.includes('?') ? '&' : '?') + 'limit=' + PAGE_SIZE + '&page=' + p;
    if (c) url += '&category=' + encodeURIComponent(c);
    return url;
  }, []);

  const fetchListPage = useCallback(async (k, c, p, q) => {
    const key = q ? ('q:' + q) : (k + '|' + (c || '') + '|' + p);
    if (pageCache.current[key]) return pageCache.current[key];
    const r = await fetch(buildUrl(k, c, p, q), { headers: headers(token) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const d = await r.json();
    let list;
    if (q) {
      const seen = new Set();
      list = [
        ...(d.series || []).map((x) => ({ ...x, isSeries: true, type: 'series' })),
        ...(d.videos || []).map((x) => ({ ...x, isSeries: false })),
      ].filter((x) => {
        const k = String(x.slug || x.id);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    } else {
      list = d.series || d.videos || [];
    }
    const result = {
      list,
      total: d.total ?? list.length,
      totalPages: d.totalPages ?? 1,
    };
    pageCache.current[key] = result;
    return result;
  }, [token, buildUrl]);

  /* ---------- primeira página / troca de aba ou categoria ---------- */
  useEffect(() => {
    const gen = ++generation.current;
    loadingRef.current = true;
    setItems([]);
    setPage(1);
    setTotalPages(1);
    setTotal(0);
    setListError('');
    setLoading(true);
    if (!query) loadCats(kind);
    (async () => {
      try {
        const d = await fetchListPage(kind, cat, 1, query);
        if (gen !== generation.current) return;
        setItems(d.list);
        setTotal(d.total);
        setTotalPages(d.totalPages);
      } catch (e) {
        if (gen === generation.current) setListError('Erro ao carregar: ' + e.message);
      } finally {
        if (gen === generation.current) {
          loadingRef.current = false;
          setLoading(false);
        }
      }
    })();
  }, [kind, cat, query, loadCats, fetchListPage]);

  /* ---------- carregamento infinito ---------- */
  const loadMore = useCallback(async () => {
    if (loadingRef.current || query || page >= totalPages) return;
    const gen = generation.current;
    loadingRef.current = true;
    setLoading(true);
    const next = page + 1;
    try {
      const d = await fetchListPage(kind, cat, next, '');
      if (gen !== generation.current) return;
      setItems((prev) => {
        const seen = new Set(prev.map((x) => String(x.slug || x.id)));
        return [...prev, ...d.list.filter((x) => !seen.has(String(x.slug || x.id)))];
      });
      setPage(next);
      setTotal(d.total);
      setTotalPages(d.totalPages);
    } catch (e) {
      if (gen === generation.current) setListError('Erro ao carregar mais: ' + e.message);
    } finally {
      if (gen === generation.current) {
        loadingRef.current = false;
        setLoading(false);
      }
    }
  }, [page, totalPages, kind, cat, query, fetchListPage]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || query || page >= totalPages) return;
    const obs = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting) loadMore();
    }, { rootMargin: '500px' });
    obs.observe(el);
    return () => obs.disconnect();
  }, [loadMore, page, totalPages, query]);

  /* ---------- carrossel TMDB (somente it disponível no catálogo) ---------- */
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await fetch('/api/trending');
        const d = await r.json();
        let list = (d.items || []).filter((x) => x && (x.slug || x.id));
        const seriesItems = list.filter((x) => x.type === 'series');
        if (seriesItems.length) {
          const ok = await Promise.all(seriesItems.map(async (x) => {
            try {
              const rr = await fetch('/api/series/' + encodeURIComponent(x.id));
              const dd = await rr.json();
              return (dd.seasons || []).some((se) => Number(se.completed || 0) > 0);
            } catch { return false; }
          }));
          const ids = new Set(seriesItems.filter((_, i) => ok[i]).map((x) => String(x.id)));
          list = list.filter((x) => x.type !== 'series' || ids.has(String(x.id)));
        }
        if (alive) setTrending(list);
      } catch { if (alive) setTrending([]); }
    })();
    return () => { alive = false; };
  }, []);

  /* ---------- player / séries ---------- */
  useEffect(() => {
    if (player && videoRef.current) {
      videoRef.current.load();
      videoRef.current.play().catch(() => {});
    }
  }, [player]);

  const openPlayer = async (slug, title) => {
    if (!slug) { window.alert('Vídeo indisponível'); return; }
    setPlayerError('');
    try {
      const active = await refreshSubscription();
      if (!active) {
        setAccessMsg('Para assistir é necessário ter um plano ativo.');
        setModal('sub');
        return;
      }
      const r = await fetch('/api/playback-token', { headers: headers(token) });
      const d = await r.json();
      if (!r.ok) {
        setHasPlan(false);
        setAccessMsg('Para assistir é necessário ter um plano ativo.');
        setModal('sub');
        return;
      }
      if (!d.token) throw new Error('token ausente');
      setModal(null);
      setPlayer({ slug, title: title || '', token: d.token });
    } catch {
      window.alert('Não foi possível iniciar a reprodução. Tente novamente.');
    }
  };

  const closePlayer = () => {
    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.removeAttribute('src');
      videoRef.current.load();
    }
    setPlayer(null);
  };

  const openSeries = async (id, title) => {
    setSeries({ id, title: title || 'Série', meta: {}, seasons: [], episodes: null, seasonLabel: '', loading: true, error: '' });
    setModal('series');
    try {
      const r = await fetch('/api/series/' + encodeURIComponent(id));
      const d = await r.json();
      setSeries((prev) => prev ? ({
        ...prev,
        title: d.series?.title || prev.title,
        meta: d.series || {},
        seasons: d.seasons || [],
        loading: false,
      }) : prev);
    } catch {
      setSeries((prev) => prev ? { ...prev, loading: false, error: 'Erro ao carregar temporadas' } : prev);
    }
  };

  const openSeason = async (num, label) => {
    if (!series) return;
    setSeries((prev) => ({ ...prev, seasonNumber: Number(num), episodes: [], seasonLabel: label || ('Temporada ' + num), loadingEpisodes: true, error: '' }));
    try {
      const r = await fetch('/api/series/' + encodeURIComponent(series.id) + '/seasons/' + encodeURIComponent(num) + '/episodes');
      const d = await r.json();
      setSeries((prev) => prev ? { ...prev, episodes: d.episodes || [], loadingEpisodes: false } : prev);
    } catch {
      setSeries((prev) => prev ? { ...prev, loadingEpisodes: false, error: 'Erro ao carregar episódios' } : prev);
    }
  };

  const openEpisode = (e) => {
    if (!e || !e.slug) return;
    if (series?.id) markWatched(series.id, series.seasonNumber, Number(e.episode));
    openPlayer(e.slug, e.title || ('Episódio ' + e.episode));
  };

  const continueWatching = async () => {
    if (!series?.id) return;
    const last = lastWatched(series.id);
    if (!last) return;
    const label = 'Temporada ' + last.season;
    try {
      const r = await fetch('/api/series/' + encodeURIComponent(series.id) + '/seasons/' + encodeURIComponent(last.season) + '/episodes');
      const d = await r.json();
      const eps = d.episodes || [];
      const next = eps.find((x) => Number(x.episode) === last.episode + 1)
        || eps.find((x) => Number(x.episode) === last.episode)
        || eps[0];
      if (next?.slug) {
        setSeries((prev) => prev ? { ...prev, seasonNumber: last.season, episodes: eps, seasonLabel: label, loadingEpisodes: false } : prev);
        openEpisode(next);
        return;
      }
    } catch { /* abre a temporada para escolher manualmente */ }
    openSeason(last.season, label);
  };

  const isSerie = (x) => x.isSeries === true || x.type === 'series' || (!!x.id && !x.slug) || (kind === 's' && !!x.id);

  const requireAccess = async () => {
    if (!token) {
      setAuthMode('register');
      setAuthMsg('Faça seu cadastro para assistir filmes e séries.');
      setModal('auth');
      return false;
    }
    let active = hasPlan;
    if (!accessReady || !hasPlan) active = await refreshSubscription();
    if (!active) {
      setAccessMsg('Para assistir é necessário ter um plano ativo.');
      setModal('sub');
      return false;
    }
    return true;
  };

  const openItem = async (x) => {
    if (!(await requireAccess())) return;
    if (isSerie(x)) openSeries(x.id, x.title);
    else openPlayer(x.slug, x.title);
  };

  /* ---------- assinatura / tickets / admin ---------- */
  useEffect(() => {
    if (modal !== 'sub' || !token) return;
    setSubError('');
    setSubNotice('');
    fetch('/api/subscription/status', { headers: headers(token) })
      .then((r) => r.json())
      .then((d) => setSubStatus(d.active
        ? 'Assinatura ativa até ' + new Date(d.subscription.expires_at).toLocaleDateString('pt-BR') + ' · ' + remainingLabel(d.subscription.expires_at)
        : 'Sem assinatura ativa'))
      .catch(() => setSubStatus(''));
    fetch('/api/settings')
      .then((r) => r.json())
      .then((d) => setSubPrice(d.subscriptionPrice ? Number(d.subscriptionPrice).toFixed(2).replace('.', ',') : ''))
      .catch(() => setSubPrice(''));
    return () => { if (pixTimer.current) clearInterval(pixTimer.current); };
  }, [modal, token]);

  const createSub = async () => {
    const cpfDigits = digitsOnly(cpf);
    const phoneDigits = digitsOnly(phone);
    setSubError('');
    if (cpfDigits.length !== 11) { setSubError('Informe um CPF com 11 dígitos.'); return; }
    if (phoneDigits.length < 10 || phoneDigits.length > 11) { setSubError('Informe o telefone com DDD.'); return; }
    hadPlanRef.current = hasPlan;
    setSubNotice('');
    setPlanNotice(null);
    setSubLoading(true);
    try {
      const r = await fetch('/api/subscription/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers(token) },
        body: JSON.stringify({ paymentMethod: 'PIX / Mercado Pago', cpf: cpfDigits, phone: phoneDigits }),
      });
      const d = await r.json();
      if (!r.ok || !d.pixCode) {
        setPix('');
        setSubError(d.error || d.message || 'Não foi possível gerar o PIX. Tente novamente.');
        return;
      }
      setPix(d.pixCode);
      if (pixTimer.current) clearInterval(pixTimer.current);
      pixTimer.current = setInterval(async () => {
        try {
          const sr = await fetch('/api/subscription/status', { headers: headers(token) });
          const sd = await sr.json();
          if (sd.active) {
            clearInterval(pixTimer.current);
            const expiresAt = sd.subscription?.expires_at;
            const title = hadPlanRef.current ? 'Plano renovado com sucesso!' : 'Plano ativado com sucesso!';
            const detail = expiresAt
              ? 'Válido até ' + new Date(expiresAt).toLocaleDateString('pt-BR') + ' · ' + remainingLabel(expiresAt)
              : 'Sem data de expiração.';
            setPlanNotice({ title, detail });
            setSubStatus(title + ' ' + detail);
            setPix('');
            setHasPlan(true);
            setAccessReady(true);
            setModal(null);
          }
        } catch { /* mantém a polling */ }
      }, 5000);
    } catch {
      setPix('');
      setSubError('Erro ao gerar PIX. Verifique sua conexão e tente novamente.');
    } finally {
      setSubLoading(false);
    }
  };

  const sendTicket = async () => {
    try {
      await fetch('/api/tickets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers(token) },
        body: JSON.stringify(ticket),
      });
      setTicketMsg('Ticket enviado!');
      setTicket({ subject: '', message: '' });
    } catch { setTicketMsg('Erro ao enviar'); }
  };

  // Dados básicos do painel (usuários + valor do plano) — carregados ao abrir Admin
  useEffect(() => {
    if (modal !== 'admin') return;
    adminLoaded.current = { payments: false, tickets: false };
    setAdminUsers(null);
    setAdminMsg('Carregando...');
    Promise.all([
      fetch('/api/admin/users', { headers: headers(token) }),
      fetch('/api/settings'),
    ])
      .then(async ([ru, rset]) => {
        const [u, set] = await Promise.all([ru.json(), rset.json()]);
        if (!ru.ok) throw new Error(u.error || ('HTTP ' + ru.status));
        setAdminUsers(u.users || []);
        setPlan({ price: String(set.subscriptionPrice ?? ''), name: set.systemName || '' });
        setAdminMsg('');
      })
      .catch((e) => setAdminMsg('Erro ao carregar: ' + e.message));
  }, [modal, token, adminRefresh]);

  // Pagamentos só são buscados quando a aba é aberta
  useEffect(() => {
    if (modal !== 'admin' || adminTab !== 'payments' || adminLoaded.current.payments) return;
    adminLoaded.current.payments = true;
    setAdminMsg('Carregando pagamentos...');
    Promise.all([
      fetch('/api/admin/subscriptions', { headers: headers(token) }),
      fetch('/api/admin/payments', { headers: headers(token) }),
    ])
      .then(async ([rs, rp]) => {
        const [s, p] = await Promise.all([rs.json(), rp.json()]);
        setSubscriptions(s.subscriptions || []);
        setPayments(p.payments || []);
        setAdminMsg('');
      })
      .catch((e) => setAdminMsg('Erro ao carregar pagamentos: ' + e.message));
  }, [modal, adminTab, token, adminRefresh]);

  // Tickets só são buscados quando a aba é aberta
  useEffect(() => {
    if (modal !== 'admin' || adminTab !== 'tickets' || adminLoaded.current.tickets) return;
    adminLoaded.current.tickets = true;
    setAdminMsg('Carregando tickets...');
    fetch('/api/admin/tickets', { headers: headers(token) })
      .then(async (r) => {
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
        setTickets(d.tickets || []);
        setAdminMsg('');
      })
      .catch((e) => setAdminMsg('Erro ao carregar tickets: ' + e.message));
  }, [modal, adminTab, token, adminRefresh]);

  const adminPost = async (url, body) => {
    setAdminMsg('Executando...');
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers(token) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
      setAdminMsg(d.message || 'Operação concluída');
      setAdminRefresh((x) => x + 1);
      return true;
    } catch (e) {
      setAdminMsg('Erro: ' + e.message);
      return false;
    }
  };

  const renewUser = async (u) => {
    const ok = await adminPost('/api/admin/users/' + u.id + '/renew');
    if (ok) {
      const until = new Date(Date.now() + 30 * 86400000);
      setAdminMsg('Assinatura de ' + u.email + ' renovada por 30 dias (até ' + until.toLocaleDateString('pt-BR') + ').');
    }
  };

  const savePlan = async () => {
    const price = Number(String(plan.price).replace(',', '.'));
    if (!(price > 0)) { setAdminMsg('Informe um valor de plano válido'); return; }
    await adminPost('/api/admin/settings', { subscriptionPrice: price, systemName: plan.name });
  };

  const startReply = (t) => {
    if (replyFor !== t.id) { setReplyFor(t.id); setReplyText(''); }
  };

  const replyTicketAdmin = async (id) => {
    if (!replyText.trim()) { setAdminMsg('Digite uma resposta antes de enviar'); return; }
    const ok = await adminPost('/api/admin/tickets/' + id + '/reply', { reply: replyText.trim() });
    if (ok) { setReplyFor(null); setReplyText(''); }
  };

  const deleteTicketAdmin = async (id) => {
    if (!window.confirm('Excluir este ticket permanentemente?')) return;
    try {
      const r = await fetch('/api/admin/tickets/' + id, { method: 'DELETE', headers: headers(token) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
      setAdminMsg('Ticket excluído');
      setAdminRefresh((x) => x + 1);
    } catch (e) { setAdminMsg('Erro: ' + e.message); }
  };

  const userEmailById = useMemo(
    () => new Map((adminUsers || []).map((u) => [String(u.id), u.email])),
    [adminUsers],
  );
  const openCount = tickets.filter((t) => t.status === 'open').length;
  const visibleTickets = tickets.filter((t) => (
    ticketFilter === 'all' || (ticketFilter === 'open' ? t.status === 'open' : t.status !== 'open')
  ));

  const subById = new Map(subscriptions.map((s) => [String(s.id), s]));
  const paymentInfo = (p) => {
    const s = subById.get(String(p.subscription_id));
    if (p.status !== 'approved') return { label: 'Aguardando pagamento', ok: false, sub: s };
    if (!s) return { label: 'Sem assinatura vinculada', ok: false, sub: s };
    if (s.status !== 'active') return { label: 'Assinatura ' + s.status, ok: false, sub: s };
    const paid = p.paid_at ? new Date(p.paid_at).getTime() : 0;
    const started = s.started_at ? new Date(s.started_at).getTime() : 0;
    const ok = paid && started && Math.abs(started - paid) < 15 * 60 * 1000;
    return { label: ok ? 'Sim — ativada pelo webhook' : 'Ativada (fora da janela do pagamento)', ok, sub: s };
  };
  const totalApproved = payments.filter((p) => p.status === 'approved').length;
  const totalAuto = payments.filter((p) => paymentInfo(p).ok).length;

  /* ---------- parâmetros de URL ---------- */
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const rt = params.get('reset_token');
    if (rt) {
      setResetToken(rt);
      setAuthMode('reset');
      setAuthMsg('Digite a nova senha para redefinir seu acesso.');
      setModal('auth');
    }
    const vt = params.get('verify_token');
    if (vt) {
      fetch('/api/auth/verify-email?token=' + encodeURIComponent(vt))
        .then((r) => r.json())
        .then((d) => window.alert(d.message || 'Email verificado'))
        .catch(() => {});
    }
  }, []);

  const scrollRow = (dir, ref) => {
    const el = ref.current;
    if (el) el.scrollBy({ left: dir * Math.max(280, el.clientWidth * 0.8), behavior: 'smooth' });
  };

  return (
    <>
      {menuOpen && (
        <div className="drawer-backdrop" onClick={() => setMenuOpen(false)}>
          <aside className="drawer" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-head">
              <div className="drawer-logo">CINE ZUNIVOX</div>
              <button className="drawer-close" aria-label="Fechar menu" onClick={() => setMenuOpen(false)}>×</button>
            </div>

            <div className="drawer-section">
              <div className="drawer-label">Navegação</div>
              <button className={'drawer-item' + (kind === 's' && !cat ? ' active' : '')} onClick={() => { setKind('s'); setCat(null); setMenuOpen(false); }}>Séries</button>
              <button className={'drawer-item' + (kind === 'm' && !cat ? ' active' : '')} onClick={() => { setKind('m'); setCat(null); setMenuOpen(false); }}>Filmes</button>
            </div>

            <div className="drawer-section">
              <div className="drawer-label">Categorias · {kind === 's' ? 'Séries' : 'Filmes'}</div>
              <button className={'drawer-item' + (!cat ? ' active' : '')} onClick={() => { setCat(null); setMenuOpen(false); }}>Todas</button>
              {cats.map((c) => (
                <button
                  key={c.slug}
                  className={'drawer-item' + (cat === c.slug ? ' active' : '')}
                  onClick={() => { setCat(c.slug); setMenuOpen(false); }}
                >
                  {c.name}
                </button>
              ))}
            </div>

            <div className="drawer-section drawer-actions">
              <div className="drawer-label">Minha conta</div>
              <button className="drawer-item" onClick={() => { setMenuOpen(false); setModal(token ? 'sub' : 'auth'); }}>
                {token ? 'Assinatura / Plano' : 'Entrar ou criar conta'}
              </button>
              {token && <button className="drawer-item" onClick={() => { setMenuOpen(false); setModal('ticket'); }}>Suporte</button>}
              {isAdmin && <button className="drawer-item" onClick={() => { setMenuOpen(false); setModal('admin'); }}>Admin</button>}
              {token && <button className="drawer-item" onClick={() => { setMenuOpen(false); doLogout(); }}>Sair</button>}
            </div>
          </aside>
        </div>
      )}

      <header>
        <button className="menu-toggle" aria-label="Abrir menu" onClick={() => setMenuOpen(true)}>☰</button>
        <div className="logo">CINE ZUNIVOX</div>
        <div className="tabs">
          <button className={'tab' + (kind === 's' ? ' active' : '')} onClick={() => { setKind('s'); setCat(null); }}>Séries</button>
          <button className={'tab' + (kind === 'm' ? ' active' : '')} onClick={() => { setKind('m'); setCat(null); }}>Filmes</button>
        </div>
        <div className="search">
          <input placeholder="Buscar título..." value={searchInput} onChange={(e) => setSearchInput(e.target.value)} />
          <button onClick={() => setQuery(searchInput.trim())}>Buscar</button>
        </div>
        <div className="header-actions">
          <button className="btn ghost" onClick={token ? doLogout : () => setModal('auth')}>{token ? 'Sair' : 'Entrar'}</button>
          {token && <button className="btn" onClick={() => { setAccessMsg(''); setModal('sub'); }}>Assinar</button>}
          {token && <button className="btn ghost" onClick={() => setModal('ticket')}>Suporte</button>}
          {isAdmin && <button className="btn ghost" id="adminBtn" onClick={() => setModal('admin')}>Admin</button>}
        </div>
      </header>

      <div className="container">
        {planNotice && (
          <div className="plan-notice" role="status">
            <div>
              <strong>{planNotice.title}</strong>
              <div className="plan-notice-detail">{planNotice.detail}</div>
            </div>
            <button aria-label="Fechar aviso" onClick={() => setPlanNotice(null)}>×</button>
          </div>
        )}
        {trending.length > 0 && (
          <section className="carousel-wrap">
            <div className="section-title">Mais vistos (TMDB)</div>
            <div className="cats-wrap">
              <button className="cat-arrow" onClick={() => scrollRow(-1, trendRowRef)} aria-label="Anterior">‹</button>
              <div className="carousel" ref={trendRowRef}>
                {trending.map((x, i) => (
                  <Card
                    key={'t' + i}
                    item={x}
                    isSeries={x.type === 'series'}
                    cls="car-card"
                    onOpen={openItem}
                    lastLabel={x.type === 'series' ? lastLabel(x.id) : ''}
                  />
                ))}
              </div>
              <button className="cat-arrow" onClick={() => scrollRow(1, trendRowRef)} aria-label="Próximo">›</button>
            </div>
          </section>
        )}

        <div className="cats-wrap main-cats">
          <button className="cat-arrow" onClick={() => scrollRow(-1, catsRowRef)} aria-label="Categorias anteriores">‹</button>
          <div className="cats" ref={catsRowRef}>
            <div className={'cat' + (!cat ? ' active' : '')} onClick={() => setCat(null)}>Todos</div>
            {cats.map((c) => (
              <div key={c.slug} className={'cat' + (cat === c.slug ? ' active' : '')} onClick={() => setCat(c.slug)}>{c.name}</div>
            ))}
          </div>
          <button className="cat-arrow" onClick={() => scrollRow(1, catsRowRef)} aria-label="Próximas categorias">›</button>
        </div>

        <div id="loading">{loading ? 'Carregando...' : ''}</div>
        {listError && <div className="msg">{listError}</div>}

        <div className="grid">
          {items.map((x, i) => (
            <Card
              key={String(x.slug || x.id) + i}
              item={x}
              isSeries={isSerie(x)}
              onOpen={openItem}
              lastLabel={isSerie(x) ? lastLabel(x.id) : ''}
            />
          ))}
        </div>

        {!query && page < totalPages && <button className="btn ghost more" onClick={loadMore}>Carregar mais</button>}
        <div id="status">{query ? items.length + ' resultados' : total + ' títulos'}</div>
        <div ref={sentinelRef} className="sentinel" />
      </div>

      {modal === 'auth' && (
        <div className="modal">
          <div className="modal-box">
            <h2>{
              authMode === 'login' ? 'Entrar'
                : authMode === 'register' ? 'Criar conta'
                  : authMode === 'forgot' ? 'Recuperar senha' : 'Redefinir senha'
            }</h2>
            {authMode === 'register' && (
              <input placeholder="Nome" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            )}
            {authMode !== 'reset' && (
              <input placeholder="Email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
            )}
            {authMode !== 'forgot' && (
              <input
                type="password"
                placeholder={authMode === 'reset' ? 'Nova senha' : 'Senha'}
                value={form.pass}
                onChange={(e) => setForm({ ...form, pass: e.target.value })}
              />
            )}
            <button onClick={submitAuth}>
              {authMode === 'login' ? 'Entrar'
                : authMode === 'register' ? 'Cadastrar'
                  : authMode === 'forgot' ? 'Enviar link' : 'Redefinir senha'}
            </button>
            {(authMode === 'login' || authMode === 'register') && (
              <button className="btn ghost" onClick={() => setAuthMode(authMode === 'login' ? 'register' : 'login')}>
                {authMode === 'login' ? 'Criar conta' : 'Já tenho conta'}
              </button>
            )}
            {authMode === 'login' && (
              <button className="btn ghost" onClick={() => { setAuthMsg(''); setAuthMode('forgot'); }}>
                Esqueci minha senha
              </button>
            )}
            {(authMode === 'forgot' || authMode === 'reset') && (
              <button className="btn ghost" onClick={() => { setAuthMsg(''); setAuthMode('login'); }}>
                Voltar para login
              </button>
            )}
            <button className="btn ghost" onClick={() => setModal(null)}>Fechar</button>
            <div className="msg">{authMsg}</div>
          </div>
        </div>
      )}

      {modal === 'sub' && (
        <div className="modal">
          <div className="sub-box">
            <h2>Assinatura Premium</h2>
            <p className="sub-intro">Acesso completo ao catálogo por 30 dias.</p>
            {subPrice && <p className="sub-price">Valor: <strong>R$ {subPrice}</strong></p>}
            {accessMsg && <div className="msg">{accessMsg}</div>}
            <div className="sub-status">{subStatus || 'Informe seus dados para gerar o PIX.'}</div>

            <label className="field-label" htmlFor="sub-cpf">CPF</label>
            <input
              id="sub-cpf"
              className="field-input"
              inputMode="numeric"
              autoComplete="off"
              maxLength={14}
              placeholder="000.000.000-00"
              value={cpf}
              onChange={(e) => setCpf(maskCpf(e.target.value))}
            />
            <div className="field-hint">Usado apenas para identificar o pagamento.</div>

            <label className="field-label" htmlFor="sub-phone">Telefone com DDD</label>
            <input
              id="sub-phone"
              className="field-input"
              inputMode="tel"
              autoComplete="tel"
              maxLength={15}
              placeholder="(11) 99999-9999"
              value={phone}
              onChange={(e) => setPhone(maskPhone(e.target.value))}
            />
            <div className="field-hint">Receba atualizações sobre o seu pedido.</div>

            {subError && <div className="sub-error">{subError}</div>}
            {subNotice && <div className="sub-notice">{subNotice}</div>}
            <button className="sub-primary" onClick={createSub} disabled={subLoading}>
              {subLoading ? 'Gerando PIX...' : 'Gerar PIX'}
            </button>

            {pix && (
              <div className="pix-box">
                <div className="pix-title">PIX gerado — escaneie ou copie o código</div>
                <img src={'https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=' + encodeURIComponent(pix)} alt="QR Code do PIX" />
                <textarea readOnly value={pix} />
                <button
                  onClick={() => navigator.clipboard?.writeText(pix)
                    .then(() => setSubNotice('Código copiado!'))
                    .catch(() => setSubError('Não foi possível copiar. Selecione o código acima.'))}
                >
                  Copiar código
                </button>
                <div className="pix-hint">Após pagar, a assinatura é ativada automaticamente nesta página.</div>
              </div>
            )}
            <button className="btn ghost" onClick={() => setModal(null)}>Fechar</button>
          </div>
        </div>
      )}

      {modal === 'ticket' && (
        <div className="modal">
          <div className="modal-box">
            <h2>Suporte</h2>
            <input placeholder="Assunto" value={ticket.subject} onChange={(e) => setTicket({ ...ticket, subject: e.target.value })} />
            <textarea placeholder="Mensagem" value={ticket.message} onChange={(e) => setTicket({ ...ticket, message: e.target.value })} />
            <button onClick={sendTicket}>Enviar ticket</button>
            <button className="btn ghost" onClick={() => setModal(null)}>Fechar</button>
            <div className="msg">{ticketMsg}</div>
          </div>
        </div>
      )}

      {modal === 'series' && series && (
        <div className="modal">
          <div className="modal-box series-box" style={{ width: 760, maxWidth: '94vw' }}>
            <h2>{series.title}</h2>
            <div className="series-meta">
              {[series.meta?.year, series.meta?.rating ? '★ ' + series.meta.rating : null, series.meta?.overview].filter(Boolean).join(' — ')}
            </div>
            <button className="btn ghost" style={{ width: 'auto', marginBottom: 12 }} onClick={() => setModal(null)}>Fechar</button>
            {lastWatched(series.id) && (
              <div className="history-bar">
                <span>
                  Último visto: T{lastWatched(series.id).season}E{lastWatched(series.id).episode}
                  {' '}— {seriesHistory[String(series.id)]?.bySeason
                    ? Object.values(seriesHistory[String(series.id)].bySeason).reduce((a, b) => a + b, 0)
                    : 0} episódio(s) assistido(s)
                </span>
                <button className="btn" onClick={continueWatching}>Continuar de onde parou</button>
              </div>
            )}
            <div className="series-subtitle">Temporadas</div>
            <div>
              {series.loading ? 'Carregando...' : series.error ? series.error : series.seasons.length
                ? series.seasons.map((se) => {
                  const ok = Number(se.completed || 0) > 0;
                  const seen = seriesHistory[String(series.id)]?.bySeason?.[String(se.number)] || 0;
                  const isLast = lastWatched(series.id)?.season === Number(se.number);
                  return (
                    <button
                      key={se.id}
                      className={'btn season-btn ' + (ok ? '' : 'ghost') + (isLast ? ' last-season' : '')}
                      onClick={() => { setHideWatched(false); openSeason(se.number, se.title || ('Temporada ' + se.number)); }}
                    >
                      Temporada {se.number}{se.title ? ' — ' + se.title : ''} ({se.completed}/{se.episodes})
                      {seen > 0 && <small> • {seen} assistido(s)</small>}
                    </button>
                  );
                })
                : 'Nenhuma temporada disponível.'}
            </div>
            {series.episodes !== null && (
              <div className="episodes-panel">
                <div className="episodes-head">
                  <b>{series.seasonLabel}</b>
                  <button className="btn ghost" style={{ width: 'auto', margin: 0 }} onClick={() => setSeries({ ...series, episodes: null })}>← Voltar às temporadas</button>
                  <label className="hide-watched">
                    <input
                      type="checkbox"
                      checked={hideWatched}
                      onChange={(e) => setHideWatched(e.target.checked)}
                    />
                    Ocultar assistidos
                  </label>
                </div>
                <div className="episodes-list">
                  {series.loadingEpisodes ? 'Carregando...' : visibleEpisodes.length
                    ? visibleEpisodes.map((e, i) => {
                      const ep = Number(e.episode);
                      const seen = isWatched(series.id, series.seasonNumber, ep);
                      const last = lastWatched(series.id);
                      const isLast = last && Number(last.season) === Number(series.seasonNumber) && last.episode === ep;
                      return (
                        <button
                          key={e.slug || i}
                          disabled={e.status !== 'COMPLETED'}
                          className={'btn season-btn ' + (e.status === 'COMPLETED' ? '' : 'ghost') + (seen ? ' watched' : '') + (isLast ? ' last' : '')}
                          onClick={() => openEpisode(e)}
                        >
                          <span>{e.episode}. {e.title || ('Episódio ' + e.episode)}</span>
                          {seen && <span className="ep-flag">Assistido</span>}
                          {isLast && <span className="ep-flag last">Último visto</span>}
                          {e.status !== 'COMPLETED' && ' (indisponível)'}
                        </button>
                      );
                    })
                    : 'Nenhum episódio disponível.'}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {modal === 'admin' && (
        <div className="modal">
          <div className="modal-box" style={{ width: 980, maxWidth: '96vw' }}>
            <h2>Painel Admin</h2>
            <button className="btn ghost" style={{ width: 'auto', margin: '0 0 14px' }} onClick={() => setModal(null)}>Fechar</button>
            <div className="admin-tabs">
              <button className={adminTab === 'users' ? 'active' : ''} onClick={() => setAdminTab('users')}>Usuários</button>
              <button className={adminTab === 'plan' ? 'active' : ''} onClick={() => setAdminTab('plan')}>Valor do plano</button>
              <button className={adminTab === 'payments' ? 'active' : ''} onClick={() => setAdminTab('payments')}>Pagamentos / Renovação</button>
              <button className={adminTab === 'tickets' ? 'active' : ''} onClick={() => setAdminTab('tickets')}>
                Tickets {openCount > 0 && <span className="tab-badge">{openCount}</span>}
              </button>
            </div>
            {adminMsg && <div className="admin-msg">{adminMsg}</div>}
            <div className="admin-panel">
              {!adminUsers ? 'Carregando...' : adminTab === 'users' && (
                <table>
                  <thead>
                    <tr>
                      <th>Usuário</th><th>Acesso</th><th>Email</th><th>Assinatura</th><th>Expira</th><th>Ações</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(adminUsers || []).map((u) => (
                      <tr key={u.id}>
                        <td>{u.name || '-'}<br /><span className="admin-muted">{u.email}</span></td>
                        <td>
                          <span className={'pill ' + (u.status === 'banned' ? 'red' : 'green')}>{u.status === 'banned' ? 'Bloqueado' : 'Liberado'}</span>
                          <br /><span className="pill">{u.email_verified ? 'Email confirmado' : 'Email pendente'}</span>
                          {u.is_admin && <><br /><span className="pill blue">Admin</span></>}
                        </td>
                        <td>#{u.id}</td>
                        <td>{u.sub_status || '-'}</td>
                        <td>{u.sub_expires ? new Date(u.sub_expires).toLocaleDateString('pt-BR') : '-'}</td>
                        <td>
                          <div className="admin-actions">
                            <button onClick={() => renewUser(u)}>Renovar</button>
                            <button onClick={() => adminPost('/api/admin/users/' + u.id + (u.status === 'banned' ? '/unban' : '/ban'))}>
                              {u.status === 'banned' ? 'Desbloquear' : 'Bloquear'}
                            </button>
                            {!u.email_verified && (
                              <button onClick={() => adminPost('/api/admin/users/' + u.id + '/verify-email')}>Confirmar email</button>
                            )}
                            <button onClick={() => { setPwdFor(u.id); setPwdValue(''); }}>Trocar senha</button>
                            {pwdFor === u.id && (
                              <div className="pwd-form">
                                <input type="password" placeholder="Nova senha (mín. 6)" value={pwdValue} onChange={(e) => setPwdValue(e.target.value)} />
                                <button onClick={async () => {
                                  if (await adminPost('/api/admin/users/' + u.id + '/password', { password: pwdValue })) { setPwdFor(null); setPwdValue(''); }
                                }}>Salvar senha</button>
                              </div>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}

              {adminTab === 'plan' && (
                <div className="admin-form">
                  <label>Valor do plano (R$)
                    <input value={plan.price} onChange={(e) => setPlan({ ...plan, price: e.target.value })} placeholder="7.90" />
                  </label>
                  <label>Nome do sistema
                    <input value={plan.name} onChange={(e) => setPlan({ ...plan, name: e.target.value })} placeholder="VOD Premium" />
                  </label>
                  <button className="btn" onClick={savePlan}>Salvar valor do plano</button>
                  <p className="admin-muted">O valor alterado passa a valer para novos pagamentos imediatamente.</p>
                </div>
              )}

              {adminTab === 'payments' && (
                <div>
                  <div className="admin-summary">
                    <span>Pagamentos aprovados: <b>{totalApproved}</b></span>
                    <span>Ativação automática confirmada: <b>{totalAuto}</b></span>
                  </div>
                  <p className="admin-muted">
                    O webhook ativa a assinatura assim que o pagamento é confirmado. Não há cobrança recorrente automática no gateway: cada renovação exige um novo PIX (ou o botão “Renovar” acima).
                  </p>
                  <table>
                    <thead>
                      <tr><th>Usuário</th><th>Valor</th><th>Pagamento</th><th>Pago em</th><th>Assinatura</th><th>Iniciada em</th><th>Expira</th><th>Ativação automática</th></tr>
                    </thead>
                    <tbody>
                      {payments.map((p) => {
                        const info = paymentInfo(p);
                        return (
                          <tr key={p.id}>
                            <td>{p.email}</td>
                            <td>R$ {Number(p.amount).toFixed(2)}</td>
                            <td>{p.status}</td>
                            <td>{p.paid_at ? new Date(p.paid_at).toLocaleString('pt-BR') : '-'}</td>
                            <td>{info.sub?.status || '-'}</td>
                            <td>{info.sub?.started_at ? new Date(info.sub.started_at).toLocaleString('pt-BR') : '-'}</td>
                            <td>{info.sub?.expires_at ? new Date(info.sub.expires_at).toLocaleString('pt-BR') : '-'}</td>
                            <td><span className={'pill ' + (info.ok ? 'green' : 'red')}>{info.label}</span></td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {adminTab === 'tickets' && (
                <div>
                  <div className="admin-tabs" style={{ marginBottom: 10 }}>
                    <button className={ticketFilter === 'open' ? 'active' : ''} onClick={() => setTicketFilter('open')}>Abertos</button>
                    <button className={ticketFilter === 'answered' ? 'active' : ''} onClick={() => setTicketFilter('answered')}>Respondidos</button>
                    <button className={ticketFilter === 'all' ? 'active' : ''} onClick={() => setTicketFilter('all')}>Todos</button>
                  </div>
                  {visibleTickets.length === 0 ? (
                    <p className="admin-muted">Nenhum ticket {ticketFilter === 'open' ? 'aberto' : ticketFilter === 'answered' ? 'respondido' : ''} no momento.</p>
                  ) : visibleTickets.map((t) => (
                    <div className="ticket-card" key={t.id}>
                      <div className="ticket-head">
                        <b>#{t.id} — {t.subject}</b>
                        <span className={'pill ' + (t.status === 'open' ? 'red' : 'green')}>
                          {t.status === 'open' ? 'Aberto' : 'Respondido'}
                        </span>
                        <span className="admin-muted">
                          {userEmailById.get(String(t.user_id)) || ('Usuário #' + t.user_id)} • {new Date(t.created_at).toLocaleString('pt-BR')}
                        </span>
                        <button className="ticket-del" onClick={() => deleteTicketAdmin(t.id)}>Excluir</button>
                      </div>
                      <div className="ticket-msg">{t.message}</div>
                      {t.admin_reply && <div className="ticket-reply"><b>Resposta:</b> {t.admin_reply}</div>}
                      {t.status === 'open' && (
                        <div className="ticket-actions">
                          <textarea
                            placeholder="Escreva a resposta para o usuário..."
                            value={replyFor === t.id ? replyText : ''}
                            onFocus={() => startReply(t)}
                            onChange={(e) => { startReply(t); setReplyText(e.target.value); }}
                          />
                          <button className="btn" onClick={() => replyTicketAdmin(t.id)}>Responder</button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {player && (
        <div className="player">
          <span className="close" onClick={closePlayer}>×</span>
          <div className="title">{player.title}</div>
          {playerError && <div className="player-error">{playerError}</div>}
          <video
            ref={videoRef}
            controls
            autoplay
            src={'/stream/' + encodeURIComponent(player.slug) + (player.token ? '?token=' + encodeURIComponent(player.token) : '')}
            onError={() => setPlayerError('Não foi possível reproduzir. Verifique seu plano e tente novamente.')}
          />
        </div>
      )}
    </>
  );
}
