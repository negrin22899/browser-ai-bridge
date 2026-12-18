import { useEffect, useState } from 'react';
import { Server, Globe, Monitor, Loader2, CheckCircle, Copy } from 'lucide-react';
import { useLanguage } from '../contexts/LanguageContext';
import { isElectron, type AiConnection, type BrowserInfo, type ChatTab } from '../hooks/useElectron';

const DEFAULT: AiConnection = {
  mode: 'api', provider: 'gemini', browser: 'chrome', format: 'openai',
  baseUrl: '', model: '', noKey: false, cdpUrl: 'http://127.0.0.1:9222', tabUrl: '', customSiteJson: '',
};
const PROVIDERS = [
  ['gemini', 'Gemini'], ['google-ai', 'Google AI Search'], ['chatgpt', 'ChatGPT'],
  ['claude', 'Claude'], ['deepseek', 'DeepSeek'], ['custom', 'Custom / собственный чат'],
];
const CUSTOM_EXAMPLE = JSON.stringify({ id: 'my-chat', url: 'http://127.0.0.1:8080',
  selectors: { input: 'textarea', sendButton: 'button[type=submit]', response: '[data-role=assistant]' } }, null, 2);
const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;

export default function Providers({ onConnected }: { onConnected?: () => void } = {}) {
  const { language } = useLanguage();
  const t = (ru: string, en: string) => language === 'ru' ? ru : en;
  const desktop = isElectron();
  const [config, setConfig] = useState<AiConnection>(DEFAULT);
  const [apiKey, setApiKey] = useState('');
  const [workspace, setWorkspace] = useState('');
  const [hasKey, setHasKey] = useState(false);
  const [clearKey, setClearKey] = useState(false);
  const [keyPersistent, setKeyPersistent] = useState(true);
  const [browsers, setBrowsers] = useState<BrowserInfo[]>([]);
  const [tabs, setTabs] = useState<ChatTab[]>([]);
  const [busy, setBusy] = useState('');
  const [loginOpen, setLoginOpen] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [connectedModel, setConnectedModel] = useState('');
  const [copied, setCopied] = useState(false);
  const [testPrompt, setTestPrompt] = useState('Hello');
  const [replies, setReplies] = useState<{ id: number; prompt: string; response: string }[]>([]);
  const [discovery, setDiscovery] = useState('');
  const [discoveredChats, setDiscoveredChats] = useState<(ChatTab & { endpoint: string })[]>([]);

  useEffect(() => {
    let disposed = false;
    if (!window.electronAPI) return;
    window.electronAPI.getAiConnection().then((saved) => {
      if (disposed) return;
      if (saved.config) setConfig({ ...DEFAULT, ...saved.config });
      setHasKey(saved.hasApiKey); setKeyPersistent(saved.keyPersistent); setLoginOpen(saved.loginOpen);
    }).catch((err) => { if (!disposed) setError(String(err)); });
    window.electronAPI.listBrowsers().then((list) => {
      if (disposed) return;
      setBrowsers(list);
      const first = list.find((browser) => browser.installed);
      if (first) setConfig((current) => list.some((b) => b.id === current.browser && b.installed)
        ? current : { ...current, browser: first.id });
    }).catch(() => {});
    window.electronAPI.loadSettings().then((settings) => {
      if (!disposed) setWorkspace(settings?.tools?.workingDirectory ?? '');
    }).catch(() => {});
    window.electronAPI.getStatus().then((status) => {
      if (!disposed && status.serverRunning && status.site) setConnectedModel(status.site);
    }).catch(() => {});
    return () => { disposed = true; };
  }, []);

  useEffect(() => {
    if (!desktop || config.mode !== 'cdp' || loginOpen || busy) return;
    let disposed = false;
    const timer = setTimeout(() => {
      window.electronAPI?.discoverAiBrowser(config).then((result) => {
        if (disposed || !result.success) return;
        const found = result.selected;
        setDiscoveredChats(result.chats ?? []);
        setDiscovery(found ? t('Браузер и вкладка найдены автоматически.', 'Browser and tab detected automatically.')
          : result.chats?.length ? t('Найдено несколько вкладок. Выберите нужную.', 'Multiple tabs found. Choose the intended chat.')
            : t('Доступные вкладки не найдены. Откройте окно чата из приложения или включите CDP.', 'No accessible tabs found. Open an app chat window or enable CDP.'));
        if (found) setConfig((current) => current.cdpUrl === config.cdpUrl && current.tabUrl === config.tabUrl
          ? { ...current, cdpUrl: found.endpoint, tabUrl: found.url, tabId: found.id } : current);
      }).catch(() => {});
    }, 500);
    return () => { disposed = true; clearTimeout(timer); };
  }, [desktop, config.mode, config.provider, config.browser, config.customSiteJson, loginOpen, busy, language]);

  useEffect(() => {
    if (!loginOpen || !window.electronAPI) return;
    const timer = setInterval(() => {
      window.electronAPI?.getAiConnection().then((state) => {
        setLoginOpen(state.loginOpen);
        if (state.loginError) { setError(state.loginError); setMessage(''); return; }
        if (!state.loginOpen) {
          setConnectedModel('');
          setMessage(t('Окно входа закрыто. Для проверки открытого чата откройте его снова. Для фонового подключения выберите «Вход один раз → фон».',
            'Sign-in window closed. Reopen it for a visible check, or choose background mode.'));
        }
      }).catch(() => {});
    }, 1000);
    return () => clearInterval(timer);
  }, [loginOpen, language]);

  function change<K extends keyof AiConnection>(key: K, value: AiConnection[K]) {
    setConfig((current) => ({ ...current, [key]: value,
      ...(['provider', 'browser', 'customSiteJson', 'cdpUrl'].includes(key) ? { tabUrl: '', tabId: '' } : {}),
      ...(key === 'tabUrl' ? { tabId: '' } : {}),
      ...(key === 'format' && value !== 'openai' ? { noKey: false } : {}) }));
    setError(''); setMessage(''); setConnectedModel('');
    if (key === 'cdpUrl') setTabs([]);
    if (key === 'provider' || key === 'tabUrl') setReplies([]);
    setCopied(false);
  }
  async function action(name: string, work: () => Promise<void>) {
    setBusy(name); setError(''); setMessage('');
    try { await work(); } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(''); }
  }
  async function connect() {
    if (!window.electronAPI) return;
    const result = await window.electronAPI.connectAi({ ...config, apiKey, clearKey, workspace });
    if (!result.success) throw new Error(result.error || 'Connection failed');
    if (result.config) setConfig(result.config);
    setConnectedModel(result.model ?? '');
    setApiKey(''); setClearKey(false);
    const saved = await window.electronAPI.getAiConnection(); setHasKey(saved.hasApiKey);
    setMessage(t('Подключение настроено. «Проверить ответ» отправит короткий запрос выбранной модели.',
      'Connection configured. Test response sends a short request to the selected model.'));
  }
  const siteArgs = config.provider === 'custom' ? '--site-config ./custom-site.json' : `--site ${config.provider}`;
  const loginCommand = `bab login ${siteArgs} --browser ${config.browser}`;
  const baseCommand = config.mode === 'api'
    ? `bab serve --connection api --api ${config.format} --api-model ${quote(config.model || 'MODEL')}${config.baseUrl ? ` --api-base-url ${quote(config.baseUrl)}` : ''}${config.noKey ? ' --api-no-key' : ''}`
    : `bab serve --connection ${config.mode} ${siteArgs} --browser ${config.browser}${config.mode === 'cdp'
      ? ` --cdp-url ${quote(config.cdpUrl)}${config.tabUrl ? ` --tab-url ${quote(config.tabUrl)}` : ''}` : ''}`;
  const command = baseCommand + (workspace.trim() ? ` --workspace ${quote(workspace.trim())}` : '');
  const field = 'w-full mt-2 px-3 py-2.5 rounded-lg bg-surface-inset border border-border text-text focus:outline-none focus:ring-2 focus:ring-accent';
  const button = 'px-4 py-2.5 rounded-lg bg-surface-inset border border-border text-text disabled:opacity-50 hover:border-accent transition-colors';
  const modes = [
    { id: 'api' as const, Icon: Server, title: t('API / локальная модель', 'API / local model'), text: t('Без браузера. Адрес, модель и ключ при необходимости.', 'No browser. Server URL, model and optional key.') },
    { id: 'managed' as const, Icon: Globe, title: t('Вход один раз → фон', 'Sign in once → background'), text: t('Отдельный профиль приложения. Обычный браузер можно закрыть.', 'Dedicated app profile. Your everyday browser can be closed.') },
    { id: 'cdp' as const, Icon: Monitor, title: t('Открытый браузер', 'Open browser'), text: t('Выберите уже открытую вкладку с чатом.', 'Select an existing chat tab.') },
  ];

  return <div className="max-w-5xl mx-auto space-y-6">
    <div><h1 className="text-2xl font-display text-text">{t('Подключить ИИ', 'Connect AI')}</h1>
      <p className="mt-2 text-text-muted">{t('Выберите способ подключения. Его можно изменить позже.', 'Choose a connection method. You can change it later.')}</p></div>
    <div className="grid md:grid-cols-3 gap-3" role="group" aria-label={t('Способ подключения', 'Connection method')}>
      {modes.map(({ id, Icon, title, text }) => <button key={id} type="button" aria-pressed={config.mode === id}
        disabled={!!busy || loginOpen} onClick={() => change('mode', id)}
        className={`text-left rounded-xl p-5 glass border transition-colors disabled:opacity-50 ${config.mode === id ? 'border-accent ring-1 ring-accent' : 'border-border hover:border-accent'}`}>
        <span className="flex items-center justify-between mb-3"><Icon className="w-6 h-6 text-accent" />
          {config.mode === id && <span className="text-xs font-semibold text-accent">{t('Выбрано', 'Selected')}</span>}
        </span><span className="block font-semibold text-text">{title}</span>
        <span className="block mt-2 text-sm text-text-muted">{text}</span>
      </button>)}
    </div>
    {!desktop && onConnected && <button className={button} onClick={() => {
      localStorage.setItem('bab-onboarded', 'true'); onConnected();
    }}>{t('Команда запущена — перейти в панель', 'Command started — continue to dashboard')}</button>}
    <div className="glass rounded-xl p-5">
      <label className="block text-sm text-text">{t('Папка проекта', 'Project folder')}
        <input aria-label={t('Папка проекта', 'Project folder')} className={field} value={workspace} disabled={!!busy || loginOpen}
          placeholder={t('Пусто — отдельная рабочая папка приложения', 'Blank uses a dedicated app workspace')}
          onChange={(e) => { setWorkspace(e.target.value); setConnectedModel(''); }} />
      </label>
      {desktop && <button type="button" disabled={!!busy || loginOpen} className={`${button} mt-3`} onClick={async () => {
        const selected = await window.electronAPI?.chooseWorkspace();
        if (selected) { setWorkspace(selected); setConnectedModel(''); }
      }}>{t('Выбрать папку проекта', 'Choose project folder')}</button>}
    </div>
    <fieldset disabled={!!busy || loginOpen} className="glass rounded-xl p-6 space-y-5 disabled:opacity-70">
      <legend className="sr-only">{t('Параметры подключения', 'Connection settings')}</legend>
      {config.mode === 'api' ? <>
        <div className="grid md:grid-cols-2 gap-5">
          <label className="text-sm text-text">{t('Формат API', 'API format')}
            <select className={field} value={config.format} onChange={(e) => change('format', e.target.value as AiConnection['format'])}>
              <option value="openai">OpenAI-compatible</option><option value="anthropic">Anthropic</option><option value="google">Google</option>
            </select></label>
          <label className="text-sm text-text">{t('Имя модели', 'Model name')}
            <input className={field} value={config.model} placeholder="model-name" onChange={(e) => change('model', e.target.value)} /></label>
        </div>
        <label className="block text-sm text-text">{t('Адрес API (пусто — стандартный адрес провайдера)', 'API base URL (blank uses the provider default)')}
          <input className={field} value={config.baseUrl} placeholder="http://127.0.0.1:11434/v1" onChange={(e) => change('baseUrl', e.target.value)} /></label>
        <label className="flex items-center gap-3 text-sm text-text"><input type="checkbox" checked={config.noKey}
          disabled={config.format !== 'openai'} onChange={(e) => change('noKey', e.target.checked)} />
          {t('Этот совместимый сервер не требует ключа', 'This compatible server does not require a key')}</label>
        {!config.noKey && <label className="block text-sm text-text">{t('Ключ API', 'API key')}
          <input type="password" autoComplete="off" className={field} value={apiKey}
            placeholder={hasKey ? t('Ключ сохранён. Оставьте пустым, чтобы сохранить его.', 'Key saved. Leave blank to keep it.') : 'API key'}
            onChange={(e) => { setApiKey(e.target.value); setConnectedModel(''); }} />
          <span className="block mt-2 text-xs text-text-muted">{keyPersistent
            ? t('В desktop-приложении ключ хранится с шифрованием средствами ОС.', 'The desktop app encrypts the key using OS storage.')
            : t('Шифрование ОС недоступно: ключ останется только до закрытия приложения.', 'OS encryption unavailable: the key lasts until the app closes.')}</span>
        </label>}
        {hasKey && !config.noKey && <label className="flex items-center gap-3 text-sm text-text"><input type="checkbox" checked={clearKey} onChange={(e) => setClearKey(e.target.checked)} />{t('Удалить сохранённый ключ', 'Remove saved key')}</label>}
      </> : <>
        <div className="grid md:grid-cols-2 gap-5">
          <label className="text-sm text-text">{t('Чат', 'Chat')}<select aria-label={t('Чат', 'Chat')} className={field} value={config.provider} onChange={(e) => change('provider', e.target.value)}>
            {PROVIDERS.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select></label>
          <label className="text-sm text-text">{t('Браузер', 'Browser')}<select aria-label={t('Браузер', 'Browser')} className={field} value={config.browser} onChange={(e) => change('browser', e.target.value)}>
            {browsers.length ? browsers.map((b) => <option key={b.id} value={b.id} disabled={!b.installed}>{b.name}{b.installed ? '' : t(' — не установлен', ' — not installed')}</option>)
              : ['chrome', 'edge', 'brave', 'chromium'].map((id) => <option key={id}>{id}</option>)}
          </select></label>
        </div>
        {config.provider === 'custom' && <label className="block text-sm text-text">{t('JSON-конфигурация собственного чата', 'Custom chat JSON configuration')}
          <textarea rows={9} className={`${field} font-mono text-xs`} value={config.customSiteJson} placeholder={CUSTOM_EXAMPLE}
            onChange={(e) => change('customSiteJson', e.target.value)} />
          <span className="block text-xs text-text-muted mt-2">{t('Адрес и селекторы поля ввода, отправки и ответа ассистента. Для CLI сохраните этот JSON в custom-site.json.', 'URL and selectors for input, submit and assistant response. For CLI, save this JSON to custom-site.json.')}</span>
        </label>}
        {config.mode === 'managed' ? <>
          <p className="text-sm text-text-muted">{t('Откройте окно входа, войдите и оставьте его открытым. Затем нажмите «Проверить открытый чат» под настройками. После обнаружения поля ввода можно отправить Hello и получить ответ прямо в этом окне. Для фонового режима позднее закройте окно и подключитесь заново.', 'Open sign-in, log in and keep the window open. Click Check open chat below. Once its input is detected, send Hello and receive a response in that same window. For background mode, close the window later and reconnect.')}</p>
          <button type="button" className={button} disabled={!desktop} onClick={() => action('login', async () => {
            const result = await window.electronAPI!.loginAi(config);
            if (!result.success) throw new Error(result.error);
            setConnectedModel(''); setLoginOpen(true); setMessage(t('Войдите в чат и оставьте окно открытым. Затем нажмите «Проверить открытый чат».', 'Sign in and keep the window open, then click Check open chat.'));
          })}>{t('Открыть окно входа', 'Open sign-in window')}</button>
        </> : <>
          <p className="text-sm text-text-muted">{t('Браузер должен быть запущен с локальным remote debugging. Обычная открытая вкладка без CDP недоступна приложению. При отключении вкладка останется открытой.', 'The browser must expose local remote debugging. A normal tab without CDP cannot be attached. Disconnecting leaves the tab open.')}</p>
          <div className="flex flex-wrap gap-3">
            <button type="button" className={button} disabled={!desktop} onClick={() => action('discover', async () => {
              const result = await window.electronAPI!.discoverAiBrowser(config);
              if (!result.success) throw new Error(result.error);
              setDiscoveredChats(result.chats ?? []);
              if (!result.selected) throw new Error(result.chats?.length ? t('Найдено несколько вкладок. Укажите адрес браузера и выберите нужную вкладку.', 'Multiple tabs found. Choose the browser endpoint and tab.') : t('Доступный чат не найден. Откройте окно чата кнопкой рядом.', 'No accessible chat found. Open a chat window using the adjacent button.'));
              const tab = result.selected;
              setConfig((current) => ({ ...current, cdpUrl: tab.endpoint, tabUrl: tab.url, tabId: tab.id }));
              setMessage(t('Адрес браузера и ссылка на чат подставлены автоматически.', 'Browser endpoint and chat URL filled automatically.'));
            })}>{t('Найти чат автоматически', 'Find chat automatically')}</button>
            <button type="button" className={button} disabled={!desktop} onClick={() => action('login', async () => {
              const result = await window.electronAPI!.loginAi(config);
              if (!result.success) throw new Error(result.error);
              setConnectedModel(''); setLoginOpen(true);
              setMessage(t('Окно чата открывается. Войдите при необходимости и нажмите «Проверить открытый чат».', 'Chat window is opening. Sign in if needed, then check the open chat.'));
            })}>{t('Открыть окно чата для подключения', 'Open chat window to connect')}</button>
          </div>
          {discovery && <p className="text-sm text-text-muted">{discovery}</p>}
          {discoveredChats.length > 1 && <label className="block text-sm text-text">{t('Найденные чаты', 'Detected chats')}
            <select className={field} aria-label={t('Найденные чаты', 'Detected chats')} value={`${config.cdpUrl}|${config.tabId ?? ''}`} onChange={(e) => {
              const found = discoveredChats.find((chat) => `${chat.endpoint}|${chat.id}` === e.target.value);
              if (!found) return;
              setConfig((current) => ({ ...current, cdpUrl: found.endpoint, tabUrl: found.url, tabId: found.id }));
              setConnectedModel(''); setReplies([]);
            }}>
              <option value="">{t('Выберите разговор', 'Choose a conversation')}</option>
              {discoveredChats.map((chat) => <option key={`${chat.endpoint}|${chat.id}`} value={`${chat.endpoint}|${chat.id}`}>{chat.title || chat.url} — {chat.url} — {chat.endpoint}</option>)}
            </select>
          </label>}
          <details className="text-sm text-text-muted"><summary className="cursor-pointer">{t('Как открыть браузер с CDP', 'How to open a browser with CDP')}</summary>
            <p className="mt-2">{t('Запустите выбранный браузер с отдельным профилем и этими параметрами, затем откройте чат и войдите:', 'Launch the selected browser with a dedicated profile and these arguments, then open the chat and sign in:')}</p>
            <code className="block mt-2 break-all">--remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 --user-data-dir=./bab-cdp-profile</code>
          </details>
          <label className="block text-sm text-text">{t('Локальный CDP-адрес', 'Local CDP endpoint')}
            <input className={field} value={config.cdpUrl} onChange={(e) => change('cdpUrl', e.target.value)} /></label>
          <button type="button" disabled={!desktop} className={button} onClick={() => action('tabs', async () => {
            const result = await window.electronAPI!.listAiTabs(config.cdpUrl);
            if (!result.success) throw new Error(result.error);
            setTabs(result.tabs ?? []);
            if (!result.tabs?.length) throw new Error(t('Открытые вкладки не найдены.', 'No open tabs found.'));
          })}>{t('Найти вкладки', 'Find tabs')}</button>
          <label className="block text-sm text-text">{t('Вкладка с выбранным чатом', 'Tab containing the selected chat')}
            {tabs.length ? <select aria-label={t('Вкладка с выбранным чатом', 'Tab containing the selected chat')} className={field} value={config.tabUrl} onChange={(e) => { change('tabUrl', e.target.value); setConfig((current) => ({ ...current, tabId: tabs.find((tab) => tab.url === e.target.value)?.id ?? '' })); }}>
              <option value="">{t('Выберите вкладку', 'Select a tab')}</option>
              {tabs.map((tab) => <option key={tab.id} value={tab.url}>{tab.title || tab.url} — {tab.url}</option>)}
            </select> : <input className={field} value={config.tabUrl} placeholder="https://…" onChange={(e) => change('tabUrl', e.target.value)} />}
          </label>
        </>}
        <button type="button" className={button} disabled={!desktop} onClick={() => action('main-browser', async () => {
          const result = await window.electronAPI!.openAiInBrowser(config);
          if (!result.success) throw new Error(result.error);
          setMessage(t('Чат открыт в основном браузере. Вход там не переносится в фоновый профиль. Чтобы подключить эту вкладку, выберите «Открытый браузер» и настройте CDP. Обычное открытие ссылки ещё не подключает чат к приложению.', 'Chat opened in your default browser. Its login does not transfer to the background profile. To connect that tab, select Open browser and configure CDP. Opening the link alone does not connect the chat.'));
        })}>{t('Открыть чат в основном браузере', 'Open chat in default browser')}</button>
        <p className="text-xs text-text-muted">{t('Если адрес не открывается (ERR_NAME_NOT_RESOLVED), проверьте DNS, прокси или VPN. Расширения основного профиля, включая VPN, отсутствуют в отдельном профиле приложения.', 'If the address fails to resolve (ERR_NAME_NOT_RESOLVED), check DNS, proxy or VPN. Extensions from your main profile, including VPN extensions, are absent from the separate app profile.')}</p>
        <p className="text-xs text-text-muted">{t('Используйте браузерное подключение для собственного интерфейса или когда сервис разрешает такую автоматизацию.', 'Use browser connections for your own interface or when the service permits this automation.')}</p>
      </>}
    </fieldset>
    {loginOpen && <div className="glass rounded-xl p-5 space-y-3">
      <p className="text-sm text-text">{t('Окно входа открыто. Проверка не отправляет сообщение; Hello отправляется только отдельной кнопкой.', 'Sign-in window is open. Checking sends no message; Hello requires a separate click.')}</p>
      <button type="button" className={button} disabled={!!busy} onClick={() => action('visible-check', async () => {
        setConnectedModel('');
        const result = await window.electronAPI!.checkLoginChat(workspace);
        if (!result.success) throw new Error(result.error);
        if (result.config) setConfig(result.config);
        setConnectedModel(result.model ?? '');
        setMessage(t('Приложение видит вкладку и готовое поле ввода. Проверка не подтверждает личность аккаунта. Теперь можно отправить Hello и проверить новый ответ.', 'Tab and ready chat input detected. This does not verify account identity. You can now send Hello and check a new response.'));
      })}>{busy === 'visible-check' && <Loader2 className="inline w-4 h-4 mr-2 animate-spin" />}{t('Проверить открытый чат', 'Check open chat')}</button>
    </div>}
    {error && <div role="alert" className="p-4 rounded-lg bg-danger/10 text-danger">{error}</div>}
    {message && <div role="status" className="p-4 rounded-lg bg-accent-soft text-text">{message}</div>}
    {config.mode !== 'api' && (connectedModel || busy === 'background') && <div className="glass rounded-xl p-5 space-y-3">
      <label className="block text-sm text-text">{t('Сообщение для проверки чата', 'Chat test message')}
        <textarea aria-label={t('Сообщение для проверки чата', 'Chat test message')} className={field} rows={3} maxLength={4000} value={testPrompt} disabled={!!busy} onChange={(e) => setTestPrompt(e.target.value)} />
      </label>
      <p className="text-xs text-text-muted">{t('Можно отправлять несколько сообщений подряд и сравнивать ответы ниже. Эти сообщения не запускают инструменты и не передают файлы проекта.', 'Send consecutive messages and compare replies below. These messages do not run tools or send project files.')}</p>
      {config.mode === 'cdp' && <div className="flex flex-wrap gap-3">
        <button type="button" className={button} disabled={!!busy} onClick={() => action('minimize', async () => {
          const result = await window.electronAPI!.minimizeAiBrowser();
          if (!result.success) throw new Error(result.error);
          setMessage(t('Браузер свёрнут. Можно продолжать отправлять сообщения; для этого режима не закрывайте его окно.', 'Browser minimized. Continue sending messages; keep its window open in this mode.'));
        })}>{t('Работать со свёрнутым браузером', 'Work with browser minimized')}</button>
        {loginOpen && <button type="button" className={button} disabled={!!busy} onClick={() => action('background', async () => {
          const result = await window.electronAPI!.backgroundAiBrowser();
          const state = await window.electronAPI!.getAiConnection(); setLoginOpen(state.loginOpen);
          if (!result.success) throw new Error(result.error);
          if (result.config) setConfig(result.config);
          setConnectedModel(result.model ?? '');
          if (result.response) setReplies((rows) => [...rows.slice(-19), { id: Date.now(), prompt: 'Background connection test. Reply with OK.', response: result.response! }]);
          setMessage(result.mode === 'headless'
            ? t('Режим без окна проверен: получен ответ. Можно продолжать переписку.', 'Windowless mode verified by a response. Continue the conversation.')
            : t('Режим без окна не прошёл проверку. Тот же чат восстановлен в свёрнутом браузере; сообщения автоматически не повторялись. Причина: ', 'Windowless mode failed. The same chat was restored in a minimized browser without resending messages. Reason: ') + result.headlessError);
        })}>{busy === 'background' && <Loader2 className="inline w-4 h-4 mr-2 animate-spin" />}{t('Проверить фон без окна (1 сообщение)', 'Test windowless mode (1 message)')}</button>}
      </div>}
    </div>}
    <div className="flex flex-wrap gap-3">
      {(busy === 'connect' || busy === 'test' || busy === 'visible-check' || busy === 'background') && <button type="button" className={button}
        onClick={async () => { await window.electronAPI?.cancelAiConnection(); setConnectedModel(''); }}>
        {t('Отменить', 'Cancel')}
      </button>}
      <button type="button" disabled={!desktop || !!busy || loginOpen} onClick={() => action('connect', connect)} className={`${button} !bg-accent !text-accent-fg`}>
        {busy === 'connect' && <Loader2 className="inline w-4 h-4 mr-2 animate-spin" />}{t('Сохранить и подключить', 'Save and connect')}
      </button>
      <button type="button" disabled={!desktop || !!busy || !connectedModel || (config.mode !== 'api' && !testPrompt.trim())} className={button} onClick={() => action('test', async () => {
        const prompt = config.mode === 'api' ? undefined : testPrompt;
        const result = await window.electronAPI!.testAiConnection(prompt);
        if (!result.success) throw new Error(result.error);
        if (prompt) setReplies((rows) => [...rows.slice(-19), { id: Date.now(), prompt, response: result.response ?? '' }]);
        setMessage(`${t('Ответ модели:', 'Model response:')} ${result.response}`);
      })}>{busy === 'test' && <Loader2 className="inline w-4 h-4 mr-2 animate-spin" />}{config.mode === 'api' ? t('Проверить ответ', 'Test response') : testPrompt.trim() === 'Hello' ? t('Отправить Hello и получить ответ', 'Send Hello and receive response') : t('Отправить сообщение и получить ответ', 'Send message and receive response')}</button>
      {connectedModel && onConnected && <button type="button" className={button} onClick={onConnected}><CheckCircle className="inline w-4 h-4 mr-2" />{t('Перейти в приложение', 'Continue to app')}</button>}
    </div>
    {connectedModel && <p className="text-sm text-success">{t('Модель для IDE:', 'Model for your IDE:')} <code>{connectedModel}</code></p>}
    {replies.length > 0 && <div className="glass rounded-xl p-5 space-y-4">
      <h2 className="font-display text-text">{t('История проверки — последние 20 ответов', 'Test history — last 20 replies')}</h2>
      {replies.map((reply, index) => <div key={reply.id} className="border-t border-border pt-3 text-sm whitespace-pre-wrap break-words">
        <p className="text-text-muted">{index + 1}. {reply.prompt}</p><p className="text-text mt-2">{reply.response}</p>
      </div>)}
    </div>}
    <details className="glass rounded-xl p-5" open={!desktop}>
      <summary className="cursor-pointer text-text font-medium">{t('Подключение через CLI', 'Connect using CLI')}</summary>
      {!desktop && <p className="mt-3 text-sm text-text-muted">{t('В веб-панели выберите параметры и выполните команду в терминале. Запуск процессов доступен в desktop-приложении.', 'Choose settings here and run the command in a terminal. Process control is available in the desktop app.')}</p>}
      <pre className="mt-4 p-4 rounded-lg bg-surface-inset text-text text-xs overflow-x-auto whitespace-pre-wrap break-all">{config.mode === 'managed' ? `${loginCommand}\n${command}` : command}</pre>
      <button type="button" className={`${button} mt-3`} onClick={async () => {
        try { await navigator.clipboard.writeText(config.mode === 'managed' ? `${loginCommand}\n${command}` : command); setCopied(true); }
        catch { setError(t('Не удалось скопировать команду.', 'Could not copy the command.')); }
      }}><Copy className="inline w-4 h-4 mr-2" />{copied ? t('Скопировано', 'Copied') : t('Копировать команду', 'Copy command')}</button>
      {config.mode === 'api' && !config.noKey && <p className="mt-3 text-xs text-text-muted">{t('Для CLI задайте ключ через переменную окружения BAB_UPSTREAM_API_KEY. Ключ из формы не включается в команду.', 'For CLI, set BAB_UPSTREAM_API_KEY in your environment. The form key is not included in the command.')}</p>}
    </details>
  </div>;
}
