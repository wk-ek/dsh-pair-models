// Browser-ready DSH plugin, no private DOM selectors or bundled React copy.
window.__ModuleLoader__.load({
  id: 'dsh-pair-models',
  factory(require) {
    const React = require('react');
    const key = 'pairTokenUsage';
    const slot = 'conversation.composer.dock';
    const num = new Intl.NumberFormat('zh-CN');
    const natural = n => Number.isSafeInteger(n) && n >= 0;
    function amount(p) {
      if (!p || !natural(p.totalTokens) || !natural(p.reported) || !natural(p.missing) || (p.missing && !p.reported)) return null;
      return { value: p.totalTokens, partial: p.missing > 0 };
    }
    function sum(parts) {
      if (!parts.length) return { value: 0, partial: false };
      if (parts.every(p => p === null)) return null;
      const value = parts.reduce((n, p) => n + (p?.value ?? 0), 0);
      return natural(value) ? { value, partial: parts.some(p => !p || p.partial) } : null;
    }
    const format = p => p ? `${p.partial ? '≥' : ''}${num.format(p.value)}` : '—';
    const CONFIG_NAMESPACE = 'pair-models';
    const CONFIG_KEY = 'dsh-pair-models#pair-models';
    const CONFIG_FIELDS = ['executorProvider', 'executorModel'];
    const DEFAULTS = {
      executorProvider: 'deepseek-account',
      executorModel: 'deepseek-flash',
    };
    const inputStyle = {
      width: '100%',
      boxSizing: 'border-box',
      padding: '6px 8px',
      borderRadius: '6px',
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-base)',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: '13px',
    };
    const labelStyle = { display: 'grid', gap: '4px', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' };
    const sectionStyle = {
      display: 'grid',
      gap: '12px',
      padding: '12px 14px',
      borderRadius: '8px',
      border: '1px solid var(--dsw-alias-border-l1)',
      background: 'var(--dsw-alias-bg-layer-1)',
    };
    const readField = (state, key) => {
      const value = state?.value;
      return typeof value?.[key] === 'string' ? value[key] : DEFAULTS[key];
    };
    const providerLabel = group => group.name && group.name !== group.id ? `${group.name} (${group.id})` : group.id;
    const modelLabel = model => model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id;
    const routeKey = (provider, model) => JSON.stringify([provider, model]);
    const parseRouteKey = (value) => {
      try {
        const parsed = JSON.parse(value);
        if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
          return { provider: parsed[0], model: parsed[1] };
        }
      } catch { /* invalid option */ }
      return undefined;
    };
    function useConfigFormSnapshot(form) {
      const [snapshot, setSnapshot] = React.useState(() => form ? form.getSnapshot() : undefined);
      React.useEffect(() => {
        if (!form) {
          setSnapshot(undefined);
          return undefined;
        }
        let alive = true;
        const sync = () => { if (alive) setSnapshot(form.getSnapshot()); };
        sync();
        const dispose = form.subscribe(sync);
        return () => { alive = false; dispose(); };
      }, [form]);
      return snapshot;
    }
    function useModelCatalog(ctx) {
      const [catalog, setCatalog] = React.useState({ status: 'loading', groups: [], error: null });
      const [attempt, setAttempt] = React.useState(0);
      React.useEffect(() => {
        let alive = true;
        setCatalog({ status: 'loading', groups: [], error: null });
        const models = ctx.remote?.models;
        if (!models || typeof models.catalog !== 'function') {
          setCatalog({ status: 'error', groups: [], error: '当前客户端不支持模型目录' });
          return undefined;
        }
        Promise.resolve(models.catalog()).then((result) => {
          if (!alive) return;
          if (!result || result.ok === false) {
            throw new Error(result?.error?.message || '模型目录读取失败');
          }
          setCatalog({ status: 'ready', groups: result.value?.groups || [], error: null });
        }).catch((error) => {
          if (alive) setCatalog({ status: 'error', groups: [], error: error instanceof Error ? error.message : String(error) });
        });
        return () => { alive = false; };
      }, [attempt]);
      return { ...catalog, reload: () => setAttempt(value => value + 1) };
    }
    function optionsFor(groups, provider, current, allowAny) {
      const rows = allowAny ? [{ value: '', label: '任意模型（该 provider）' }] : [];
      const group = groups.find(item => item.id === provider);
      for (const model of group?.models || []) {
        rows.push({ value: model.id, label: modelLabel(model) });
      }
      if (!allowAny && current && !rows.some(row => row.value === current)) {
        rows.push({ value: current, label: `${current}（当前值）` });
      }
      if (allowAny && current && !rows.some(row => row.value === current)) {
        rows.push({ value: current, label: `${current}（当前值）` });
      }
      if (rows.length === 0) {
        rows.push({ value: '', label: '请选择模型' });
      }
      return rows;
    }
    function providerOptions(groups, current) {
      const rows = groups.map(group => ({
        value: group.id,
        label: providerLabel(group),
      }));
      if (current && !rows.some(row => row.value === current)) {
        rows.push({ value: current, label: `${current}（当前值）` });
      }
      return rows;
    }
    function PairSettings(ctx) {
      return function PairSettingsPage(props) {
        const { form } = props;
        const state = form?.state;
        const catalog = useModelCatalog(ctx);
        const [draft, setDraft] = React.useState(() => Object.fromEntries(CONFIG_FIELDS.map(key => [key, readField(state, key)])));
        const [dirty, setDirty] = React.useState(false);
        const [saving, setSaving] = React.useState(false);
        const [message, setMessage] = React.useState('');
        const [error, setError] = React.useState('');
        const acceptedKey = CONFIG_FIELDS.map(key => readField(state, key)).join('\u0000');
        React.useEffect(() => {
          if (!dirty) setDraft(Object.fromEntries(CONFIG_FIELDS.map(key => [key, readField(state, key)])));
        }, [acceptedKey, dirty]);
        if (props.view === 'summary') {
          return '配置执行模型；主管模型使用 DSH 自带的会话模型选择框。';
        }
        if (!form || !state) {
          return React.createElement('p', { style: { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: '13px' } }, '配置表单尚未就绪或该配置不可编辑；请刷新插件页后重试。');
        }
        const locked = saving || !state.writable;
        const disabled = locked || state.status !== 'ready';
        const update = (key, value) => {
          setDraft(current => ({ ...current, [key]: value }));
          setDirty(true);
          setMessage('');
          setError('');
        };
        const changeProvider = (provider) => {
          const group = catalog.groups.find(item => item.id === provider);
          setDraft((current) => {
            const models = group?.models || [];
            const keep = current.executorModel && models.some(model => model.id === current.executorModel);
            return { ...current, executorProvider: provider, executorModel: keep ? current.executorModel : (models[0]?.id || '') };
          });
          setDirty(true);
          setMessage('');
          setError('');
        };
        const save = async () => {
          setSaving(true);
          setMessage('');
          setError('');
          const ops = [];
          const next = Object.fromEntries(CONFIG_FIELDS.map(key => [key, draft[key].trim()]));
          if (!next.executorProvider || !next.executorModel) {
            setSaving(false);
            setError('执行模型的 provider 与 model 不能为空');
            return;
          }
          for (const key of CONFIG_FIELDS) {
            if (next[key] !== readField(state, key)) {
              ops.push({ op: 'set', path: [key], value: next[key] });
            }
          }
          if (!ops.length) {
            setSaving(false);
            setMessage('配置未修改');
            return;
          }
          try {
            const ok = await form.mutate(ops, state.revision);
            if (ok) setMessage('已保存，执行模型已更新。');
            else setError('保存未生效：可能版本冲突、配置只读或校验失败，请重试或刷新插件页。');
            if (ok) setDraft(next);
          } catch (caught) {
            setError(caught instanceof Error ? caught.message : String(caught));
          } finally {
            setSaving(false);
          }
        };
        const renderControl = (kind, value, onChange) => {
          const provider = draft.executorProvider;
          if (catalog.status === 'ready' && catalog.groups.length > 0) {
            const rows = kind === 'provider'
              ? providerOptions(catalog.groups, value)
              : optionsFor(catalog.groups, provider, value, false);
            return React.createElement('select', {
              style: inputStyle,
              value,
              disabled: locked,
              onChange: event => (kind === 'provider' ? changeProvider(event.target.value) : onChange(event.target.value)),
            }, rows.map(row => React.createElement('option', { key: row.value, value: row.value }, row.label)));
          }
          return React.createElement('input', {
            style: inputStyle,
            type: 'text',
            value,
            placeholder: kind === 'provider' ? '例如 deepseek-account' : '例如 deepseek-flash',
            disabled: locked,
            onChange: event => onChange(event.target.value),
          });
        };
        const section = React.createElement('section', { style: sectionStyle },
          React.createElement('div', null,
            React.createElement('strong', { style: { fontSize: '13px', color: 'var(--dsw-alias-label-primary)' } }, '执行模型'),
            React.createElement('div', { style: { marginTop: '2px', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } }, 'workflow 必须显式委派到该路由；主管模型请使用输入框下方工具栏里 DSH 自带的模型选择框。')),
          React.createElement('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' } },
            React.createElement('label', { style: labelStyle },
              React.createElement('span', null, 'Provider'),
              renderControl('provider', draft.executorProvider, value => update('executorProvider', value))),
            React.createElement('label', { style: labelStyle },
              React.createElement('span', null, '模型'),
              renderControl('model', draft.executorModel, value => update('executorModel', value)))));
        return React.createElement('div', { style: { display: 'grid', gap: '14px' } },
          React.createElement('p', { style: { margin: 0, fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' } },
            '主管模型使用输入框下方工具栏里 DSH 自带的模型选择框；这里只配置执行模型（也可以在输入框下方工具栏的“执行”下拉框里切换）。执行模型用于 workflow 委派，执行层子代理不再允许继续派生子代理。'),
          state.status === 'loading' ? React.createElement('p', { style: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-dimmed)' } }, '正在读取当前配置…') : null,
          state.status === 'unavailable' ? React.createElement('p', { style: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-state-warn-primary)' } }, '当前配置不可用。') : null,
          catalog.status === 'loading' ? React.createElement('p', { style: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-dimmed)' } }, '正在读取可用模型目录…') : null,
          catalog.status === 'error' ? React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            React.createElement('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-state-warn-primary)' } }, `模型目录不可用，可直接填写 provider/model：${catalog.error}`),
            React.createElement('button', {
              type: 'button',
              onClick: catalog.reload,
              style: { padding: '3px 8px', borderRadius: '4px', border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', cursor: 'pointer' },
            }, '重试')) : null,
          section,
          React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
            React.createElement('button', {
              type: 'button',
              onClick: save,
              disabled,
              style: {
                padding: '6px 14px',
                borderRadius: '6px',
                border: '1px solid var(--dsw-alias-border-l2)',
                background: disabled ? 'var(--dsw-alias-bg-layer-2)' : 'var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary))',
                color: disabled ? 'var(--dsw-alias-label-dimmed)' : 'var(--dsw-alias-label-on-color, #fff)',
                fontSize: '13px',
                cursor: disabled ? 'default' : 'pointer',
              },
            }, saving ? '保存中…' : '保存'),
            message ? React.createElement('span', { role: 'status', 'aria-live': 'polite', style: { fontSize: '12px', color: 'var(--dsw-alias-state-success-primary)' } }, message) : null,
            error ? React.createElement('span', { role: 'alert', 'aria-live': 'assertive', style: { fontSize: '12px', color: 'var(--dsw-alias-state-error-primary)' } }, error) : null),
          !state.writable ? React.createElement('p', { style: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-dimmed)' } }, '当前配置不可写。') : null);
      };
    }
    function SupervisorRoleLabel({ sessionId, useSessions }) {
      const isChild = useSessions(s => sessionId ? s.byId[sessionId]?.origin === 'subagent' : true);
      if (!sessionId || isChild) return null;
      return React.createElement('span', {
        'data-dsh-pair-role': 'supervisor',
        title: '主管模型：使用输入框下方工具栏里 DSH 自带的模型选择框',
        style: { fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' },
      }, '主管');
    }
    function ExecutorModelPicker({ sessionId, useSessions, ctx, form }) {
      const isChild = useSessions(s => sessionId ? s.byId[sessionId]?.origin === 'subagent' : true);
      const snapshot = useConfigFormSnapshot(form);
      const catalog = useModelCatalog(ctx);
      const [pending, setPending] = React.useState(null);
      const [saving, setSaving] = React.useState(false);
      const [error, setError] = React.useState('');
      const snapshotKey = snapshot?.status === 'ready'
        ? routeKey(readField(snapshot, 'executorProvider'), readField(snapshot, 'executorModel'))
        : null;
      React.useEffect(() => {
        if (pending !== null && snapshotKey === pending) setPending(null);
      }, [pending, snapshotKey]);
      if (!sessionId || isChild) return null;
      const value = pending ?? snapshotKey ?? '';
      const groups = [];
      for (const group of catalog.groups || []) {
        const options = (group.models || []).map(model => ({
          value: routeKey(group.id, model.id),
          label: `${providerLabel(group)} / ${modelLabel(model)}`,
        }));
        if (options.length) groups.push({ id: group.id, label: providerLabel(group), options });
      }
      if (value) {
        const route = parseRouteKey(value);
        if (route && !groups.some(group => group.options.some(option => option.value === value))) {
          groups.unshift({ id: 'current', label: '当前值', options: [{ value, label: `${route.provider} / ${route.model}` }] });
        }
      }
      if (!value || !groups.some(group => group.options.some(option => option.value === value))) {
        groups.unshift({ id: 'placeholder', label: ' ', options: [{ value: '', label: snapshot?.status === 'ready' ? '选择执行模型' : '读取执行模型…' }] });
      }
      const canEdit = !!form && snapshot?.status === 'ready' && snapshot.writable && !saving
        && catalog.status === 'ready' && catalog.groups.length > 0;
      const change = async (event) => {
        const route = parseRouteKey(event.target.value);
        if (!route || !form) return;
        const nextValue = event.target.value;
        setPending(nextValue);
        setSaving(true);
        setError('');
        try {
          const latest = form.getSnapshot();
          const ok = await form.mutate([
            { op: 'set', path: ['executorProvider'], value: route.provider },
            { op: 'set', path: ['executorModel'], value: route.model },
          ], latest.revision);
          if (!ok) {
            setPending(null);
            setError('配置只读或校验未通过');
          }
        } catch (caught) {
          setPending(null);
          setError(caught instanceof Error ? caught.message : String(caught));
        } finally {
          setSaving(false);
        }
      };
      const select = React.createElement('select', {
        'aria-label': '执行模型',
        title: '执行模型（主管模型请使用同栏中 DSH 自带的模型选择框）',
        value,
        disabled: !canEdit,
        onChange: change,
        style: {
          height: '22px',
          maxWidth: '200px',
          minWidth: '84px',
          padding: '0 4px',
          borderRadius: '4px',
          border: '1px solid var(--dsw-alias-border-l1)',
          background: 'var(--dsw-alias-bg-base)',
          color: 'var(--dsw-alias-label-primary)',
          fontSize: '11px',
        },
      }, groups.map(group => React.createElement('optgroup', { key: group.id, label: group.label },
        group.options.map(option => React.createElement('option', { key: option.value || 'placeholder', value: option.value }, option.label)))));
      return React.createElement('span', {
        'data-dsh-pair-role': 'executor',
        style: { display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap', minWidth: 0 },
      },
      React.createElement('span', { title: '执行模型（主管模型请使用同栏中 DSH 自带的模型选择框）' }, '执行'),
      select,
      catalog.status === 'error' ? React.createElement('button', {
        type: 'button',
        onClick: catalog.reload,
        title: catalog.error || '模型目录读取失败',
        style: { padding: '1px 6px', borderRadius: '4px', border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', fontSize: '11px', cursor: 'pointer' },
      }, '重试') : null,
      saving ? React.createElement('span', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-dimmed)' } }, '保存中…') : null,
      error ? React.createElement('span', { role: 'alert', title: error, style: { fontSize: '11px', color: 'var(--dsw-alias-state-error-primary)' } }, '保存失败') : null);
    }
    async function loadChildren(remote, ids, signal) {
      const values = new Array(ids.length).fill(null);
      let next = 0;
      async function worker() {
        while (!signal.aborted && next < ids.length) {
          const i = next++;
          try {
            const result = await remote.projections({sessionId: ids[i]}, signal);
            if (result.ok) values[i] = amount(result.value?.values?.[key]);
          } catch { /* permissions, deleted history, gateway offline, cancellation */ }
        }
      }
      await Promise.all(Array.from({length: Math.min(3, ids.length)}, worker));
      return values;
    }
    function apply(ctx) {
      function Meter({sessionId, useProjection, useSession, useSessions}) {
        // Child projections are executor-side and must not be labelled supervisor.
        const isChild = useSessions(s => s.byId[sessionId]?.origin === 'subagent');
        const parent = useProjection(key);
        const running = useSession(s => s.running);
        const childKey = Array.isArray(parent?.childIds) ? JSON.stringify([...new Set(parent.childIds.filter(id => typeof id === 'string' && id && id !== sessionId))]) : null;
        const [row, setRow] = React.useState(null);
        const cacheRef = React.useRef(null);
        const runRef = React.useRef(running);
        React.useEffect(() => { runRef.current = running; }, [running]);
        React.useEffect(() => {
          if (!sessionId || !childKey || childKey === '[]') return;
          const ids = JSON.parse(childKey);
          const ctl = new AbortController();
          const cache = cacheRef.current?.sessionId === sessionId ? cacheRef.current.values : new Map();
          cacheRef.current = {sessionId, values: cache};
          for (const id of cache.keys()) if (!ids.includes(id)) cache.delete(id);
          let timer, busy = false, cursor = 0;
          async function refresh() {
            if (busy || ctl.signal.aborted || document.hidden) return;
            clearTimeout(timer);
            busy = true;
            try {
              // Bootstrap unseen children once. Then refresh the newest plus a rotating
              // older child, including after parent idle (background workflows can finish later).
              const unseen = ids.filter(id => !cache.has(id));
              const batch = unseen.length ? unseen : [...new Set([ids[ids.length-1], ids[cursor++ % Math.max(1,ids.length-1)]])];
              const parts = await loadChildren(ctx.remote.session, batch, ctl.signal);
              if (!ctl.signal.aborted) {
                batch.forEach((id,i) => cache.set(id,parts[i]));
                setRow({ sessionId, childKey, executor: sum(ids.map(id => cache.get(id) ?? null)) });
              }
            } finally {
              busy = false;
              if (!ctl.signal.aborted) timer = setTimeout(refresh, runRef.current ? 12000 : 30000);
            }
          }
          void refresh();
          document.addEventListener('visibilitychange', refresh);
          return () => { ctl.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', refresh); };
        }, [sessionId, childKey]);
        const executor = childKey === '[]' ? sum([]) : row?.sessionId === sessionId && row?.childKey === childKey ? row.executor : null;
        if (!sessionId || isChild) return null;
        return React.createElement('span', {
          'data-dsh-pair-tokens': '',
          title: '累计已上报 token：主管为本会话，执行为已关联执行会话。≥ 表示部分用量，— 表示暂不可用。',
          style: { fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-secondary,inherit)', fontVariantNumeric: 'tabular-nums', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
        }, `主管 ${format(amount(parent))} · 执行 ${format(executor)} token`);
      }
      ctx.slots.inject(slot, () => ctx.slots.register({name: slot, id: 'pair-token-usage', order: 1, registrant: 'dsh-pair-models'}, Meter));
      const pairConfigForm = ctx.configForms?.get ? ctx.configForms.get(CONFIG_NAMESPACE) : undefined;
      const ExecutorPicker = (props) => React.createElement(ExecutorModelPicker, { ...props, ctx, form: pairConfigForm });
      ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
        name: 'conversation.input.right',
        id: 'pair-executor-model',
        order: 1000,
      }, ExecutorPicker));
      ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
        name: 'conversation.input.right',
        id: 'pair-supervisor-label',
        order: 1001,
      }, SupervisorRoleLabel));
      const PairSettingsPage = PairSettings(ctx);
      ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
        name: 'plugins.row.config',
        key: CONFIG_KEY,
      }, PairSettingsPage));
    }
    return { inject: ['slots', 'remote', 'remote.session', 'remote.models', 'configForms'], apply };
  }
});
