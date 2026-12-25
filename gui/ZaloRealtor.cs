using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace ZaloRealtorGui
{
    static class NativeMethods
    {
        public const uint ES_CONTINUOUS = 0x80000000u;
        public const uint ES_SYSTEM_REQUIRED = 0x00000001u;

        public const uint POWER_REQUEST_CONTEXT_VERSION = 0u;
        public const uint POWER_REQUEST_CONTEXT_SIMPLE_STRING = 0x1u;

        public const int PowerRequestSystemRequired = 1;
        public const int PowerRequestExecutionRequired = 3;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct POWER_REQUEST_CONTEXT
        {
            public uint Version;
            public uint Flags;
            [MarshalAs(UnmanagedType.LPWStr)]
            public string SimpleReasonString;
            public IntPtr Reserved1;
            public IntPtr Reserved2;
            public IntPtr Reserved3;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        public static extern uint SetThreadExecutionState(uint esFlags);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr PowerCreateRequest(ref POWER_REQUEST_CONTEXT context);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool PowerSetRequest(IntPtr powerRequest, int requestType);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool PowerClearRequest(IntPtr powerRequest, int requestType);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr hObject);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool DestroyIcon(IntPtr hIcon);
    }

    static class EnvStore
    {
        public static Dictionary<string, string> Read(string path)
        {
            Dictionary<string, string> map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (!File.Exists(path))
            {
                return map;
            }
            string[] lines = File.ReadAllLines(path, Encoding.UTF8);
            for (int i = 0; i < lines.Length; i++)
            {
                string trimmed = lines[i].Trim();
                if (trimmed.Length == 0 || trimmed.StartsWith("#"))
                {
                    continue;
                }
                int eq = trimmed.IndexOf('=');
                if (eq <= 0)
                {
                    continue;
                }
                string key = trimmed.Substring(0, eq).Trim();
                string val = trimmed.Substring(eq + 1).Trim();
                map[key] = val;
            }
            return map;
        }

        public static void SaveUpdates(string envPath, string examplePath, Dictionary<string, string> updates)
        {
            string sourcePath = File.Exists(envPath) ? envPath : (File.Exists(examplePath) ? examplePath : null);
            List<string> lines = new List<string>();
            if (sourcePath != null)
            {
                lines.AddRange(File.ReadAllLines(sourcePath, Encoding.UTF8));
            }

            HashSet<string> applied = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < lines.Count; i++)
            {
                string raw = lines[i];
                string trimmed = raw.Trim();
                if (trimmed.Length == 0 || trimmed.StartsWith("#"))
                {
                    continue;
                }
                int eq = trimmed.IndexOf('=');
                if (eq <= 0)
                {
                    continue;
                }
                string key = trimmed.Substring(0, eq).Trim();
                string newVal;
                if (updates.TryGetValue(key, out newVal))
                {
                    lines[i] = key + "=" + (newVal ?? "");
                    applied.Add(key);
                }
            }

            foreach (KeyValuePair<string, string> kv in updates)
            {
                if (!applied.Contains(kv.Key))
                {
                    lines.Add(kv.Key + "=" + (kv.Value ?? ""));
                }
            }

            File.WriteAllLines(envPath, lines.ToArray(), new UTF8Encoding(false));
        }

        public static string Get(Dictionary<string, string> map, string key, string fallback)
        {
            string val;
            if (map.TryGetValue(key, out val) && val != null && val.Trim().Length > 0)
            {
                return val.Trim();
            }
            return fallback;
        }
    }

    public class MainForm : Form
    {
        private readonly string _rootDir;
        private readonly string _envPath;
        private readonly string _envExamplePath;
        private readonly string _dataDir;
        private readonly string _browsersDir;

        private Process _parserProcess;
        private DateTime _startedAtUtc;
        private bool _isRunning;
        private bool _isInstalling;
        private bool _forceExit;
        private readonly object _procLock = new object();
        private float _dpiScale = 1.0f;
        private IntPtr _powerRequestHandle = IntPtr.Zero;
        private bool _powerSystemSet;
        private bool _powerExecSet;

        // Colors
        private readonly Color _bgColor = Color.FromArgb(245, 247, 250);
        private readonly Color _cardColor = Color.White;
        private readonly Color _borderColor = Color.FromArgb(224, 229, 236);
        private readonly Color _textPrimary = Color.FromArgb(24, 32, 44);
        private readonly Color _textMuted = Color.FromArgb(100, 112, 130);
        private readonly Color _green = Color.FromArgb(16, 163, 98);
        private readonly Color _greenHover = Color.FromArgb(13, 138, 82);
        private readonly Color _red = Color.FromArgb(217, 56, 56);
        private readonly Color _redHover = Color.FromArgb(185, 42, 42);
        private readonly Color _blue = Color.FromArgb(0, 120, 212);

        // Controls - Header / Status / Main Tab
        private TabControl _tabs;
        private Panel _statusBanner;
        private Label _lblStatusDot;
        private Label _lblStatusTitle;
        private Label _lblStatusSub;
        private Button _btnToggle;
        private Label _lblChkNode;
        private Label _lblChkNpm;
        private Label _lblChkBrowser;
        private Label _lblChkEnv;
        private TextBox _txtLog;
        private System.Windows.Forms.Timer _uptimeTimer;

        // Controls - Settings Tab
        private TextBox _txtBotToken;
        private TextBox _txtForumChatId;
        private TextBox _txtMarkerEmoji;
        private ComboBox _cmbCity;
        private NumericUpDown _numBatchIdle;
        private CheckBox _chkHeadless;
        private CheckBox _chkImportHistory;
        private Label _lblSettingsSaved;

        // Controls - Install Tab
        private Label _lblInstNode;
        private Label _lblInstNpm;
        private Label _lblInstBrowser;
        private Button _btnInstallAll;
        private Button _btnGitPull;
        private Button _btnBuildZip;
        private ProgressBar _progressBar;
        private TextBox _txtInstallLog;

        // Tray
        private NotifyIcon _trayIcon;
        private ToolStripMenuItem _trayToggleItem;
        private Icon _iconRunning;
        private Icon _iconStopped;

        public MainForm(string rootDir)
        {
            _rootDir = rootDir;
            _envPath = Path.Combine(_rootDir, ".env");
            _envExamplePath = Path.Combine(_rootDir, ".env.example");
            _dataDir = Path.Combine(_rootDir, "data");
            _browsersDir = Path.Combine(_rootDir, "browsers");

            BuildUi();
            SetupTray();
            LoadSettingsFromEnv();
            RefreshEnvironmentChecks();
            UpdateUiState(false);

            _uptimeTimer = new System.Windows.Forms.Timer();
            _uptimeTimer.Interval = 1000;
            _uptimeTimer.Tick += OnUptimeTick;
            _uptimeTimer.Start();
        }

        private int S(int px)
        {
            return (int)Math.Round(px * _dpiScale);
        }

        private void BuildUi()
        {
            using (Graphics g = this.CreateGraphics())
            {
                _dpiScale = Math.Max(1.0f, g.DpiX / 96.0f);
            }

            this.Text = "Zalo → Telegram Помощник риэлтора";
            this.Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            this.BackColor = _bgColor;
            this.ForeColor = _textPrimary;
            this.AutoScaleMode = AutoScaleMode.None;

            Rectangle wa = Screen.PrimaryScreen.WorkingArea;
            int initW = Math.Min(S(860), Math.Max(480, wa.Width - S(40)));
            int initH = Math.Min(S(680), Math.Max(400, wa.Height - S(40)));
            int minW = Math.Min(S(680), initW);
            int minH = Math.Min(S(540), initH);
            this.ClientSize = new Size(initW, initH);
            this.MinimumSize = new Size(minW, minH);
            this.StartPosition = FormStartPosition.CenterScreen;

            string icoPath = Path.Combine(_rootDir, "gui", "app.ico");
            if (File.Exists(icoPath))
            {
                try { this.Icon = new Icon(icoPath); } catch { }
            }

            _tabs = new TabControl();
            _tabs.Dock = DockStyle.Fill;
            _tabs.Padding = new Point(S(14), S(6));
            _tabs.Font = new Font("Segoe UI", 10f, FontStyle.Regular);

            TabPage tabMain = new TabPage("  Главная  ");
            tabMain.BackColor = _bgColor;
            tabMain.Padding = new Padding(S(14));
            BuildMainTab(tabMain);

            TabPage tabSettings = new TabPage("  Настройки  ");
            tabSettings.BackColor = _bgColor;
            tabSettings.Padding = new Padding(S(14));
            BuildSettingsTab(tabSettings);

            TabPage tabInstall = new TabPage("  Установка и ZIP  ");
            tabInstall.BackColor = _bgColor;
            tabInstall.Padding = new Padding(S(14));
            BuildInstallTab(tabInstall);

            _tabs.TabPages.Add(tabMain);
            _tabs.TabPages.Add(tabSettings);
            _tabs.TabPages.Add(tabInstall);

            this.Controls.Add(_tabs);
            this.FormClosing += OnMainFormClosing;
        }

        private Panel CreateCard(int padding)
        {
            Panel p = new Panel();
            p.BackColor = _cardColor;
            p.Padding = new Padding(S(padding));
            p.Resize += delegate { p.Invalidate(); };
            p.Paint += delegate(object sender, PaintEventArgs e)
            {
                using (Pen pen = new Pen(_borderColor, 1))
                {
                    e.Graphics.DrawRectangle(pen, 0, 0, p.Width - 1, p.Height - 1);
                }
            };
            return p;
        }

        private void BuildMainTab(TabPage page)
        {
            TableLayoutPanel root = new TableLayoutPanel();
            root.Dock = DockStyle.Fill;
            root.ColumnCount = 1;
            root.RowCount = 4;
            root.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));

            // Row 0: Status banner + big toggle button
            _statusBanner = CreateCard(16);
            _statusBanner.Dock = DockStyle.Fill;
            _statusBanner.AutoSize = true;
            _statusBanner.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            _statusBanner.Margin = new Padding(0, 0, 0, S(10));

            TableLayoutPanel bannerGrid = new TableLayoutPanel();
            bannerGrid.Dock = DockStyle.Fill;
            bannerGrid.AutoSize = true;
            bannerGrid.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            bannerGrid.ColumnCount = 2;
            bannerGrid.RowCount = 1;
            bannerGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            bannerGrid.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            bannerGrid.RowStyles.Add(new RowStyle(SizeType.AutoSize));

            TableLayoutPanel statusTextGrid = new TableLayoutPanel();
            statusTextGrid.Dock = DockStyle.Fill;
            statusTextGrid.AutoSize = true;
            statusTextGrid.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            statusTextGrid.ColumnCount = 1;
            statusTextGrid.RowCount = 2;
            statusTextGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            statusTextGrid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            statusTextGrid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            statusTextGrid.Margin = new Padding(0, 0, S(12), 0);

            FlowLayoutPanel titleRow = new FlowLayoutPanel();
            titleRow.Dock = DockStyle.Fill;
            titleRow.AutoSize = true;
            titleRow.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            titleRow.WrapContents = false;
            titleRow.Margin = new Padding(0);

            _lblStatusDot = new Label();
            _lblStatusDot.Text = "●";
            _lblStatusDot.Font = new Font("Segoe UI", 20f, FontStyle.Bold);
            _lblStatusDot.AutoSize = true;
            _lblStatusDot.Margin = new Padding(0, 0, S(8), 0);

            _lblStatusTitle = new Label();
            _lblStatusTitle.Text = "ОСТАНОВЛЕН";
            _lblStatusTitle.Font = new Font("Segoe UI", 16f, FontStyle.Bold);
            _lblStatusTitle.AutoSize = true;
            _lblStatusTitle.Anchor = AnchorStyles.Left;
            _lblStatusTitle.Margin = new Padding(0, S(3), 0, 0);

            titleRow.Controls.Add(_lblStatusDot);
            titleRow.Controls.Add(_lblStatusTitle);

            _lblStatusSub = new Label();
            _lblStatusSub.Text = "Нажмите «Включить парсер», чтобы начать отслеживать чаты Zalo.";
            _lblStatusSub.Font = new Font("Segoe UI", 9.2f, FontStyle.Regular);
            _lblStatusSub.ForeColor = _textMuted;
            _lblStatusSub.AutoSize = true;
            _lblStatusSub.Dock = DockStyle.Fill;
            _lblStatusSub.Margin = new Padding(S(2), S(4), 0, 0);

            statusTextGrid.Controls.Add(titleRow, 0, 0);
            statusTextGrid.Controls.Add(_lblStatusSub, 0, 1);

            _btnToggle = new Button();
            _btnToggle.AutoSize = true;
            _btnToggle.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            _btnToggle.MinimumSize = new Size(S(215), S(54));
            _btnToggle.Padding = new Padding(S(16), S(10), S(16), S(10));
            _btnToggle.Anchor = AnchorStyles.Right;
            _btnToggle.Margin = new Padding(S(8), S(4), 0, S(4));
            _btnToggle.FlatStyle = FlatStyle.Flat;
            _btnToggle.FlatAppearance.BorderSize = 0;
            _btnToggle.ForeColor = Color.White;
            _btnToggle.BackColor = _green;
            _btnToggle.Font = new Font("Segoe UI", 11f, FontStyle.Bold);
            _btnToggle.Text = "▶  ВКЛЮЧИТЬ ПАРСЕР";
            _btnToggle.Cursor = Cursors.Hand;
            _btnToggle.Click += OnToggleClicked;

            bannerGrid.Controls.Add(statusTextGrid, 0, 0);
            bannerGrid.Controls.Add(_btnToggle, 1, 0);
            _statusBanner.Controls.Add(bannerGrid);

            // Row 1: Environment checklist
            Panel chkCard = CreateCard(12);
            chkCard.Dock = DockStyle.Fill;
            chkCard.AutoSize = true;
            chkCard.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            chkCard.Margin = new Padding(0, 0, 0, S(10));

            TableLayoutPanel chkGrid = new TableLayoutPanel();
            chkGrid.Dock = DockStyle.Fill;
            chkGrid.AutoSize = true;
            chkGrid.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            chkGrid.ColumnCount = 3;
            chkGrid.RowCount = 2;
            chkGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 34f));
            chkGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 33f));
            chkGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 33f));
            chkGrid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            chkGrid.RowStyles.Add(new RowStyle(SizeType.AutoSize));

            _lblChkNode = MakeCheckLabel("Node.js: проверка...");
            _lblChkNpm = MakeCheckLabel("Пакеты npm: проверка...");
            _lblChkBrowser = MakeCheckLabel("Chromium: проверка...");
            _lblChkEnv = MakeCheckLabel("Telegram (.env): проверка...");

            Button btnRefresh = new Button();
            btnRefresh.Text = "↻ Проверить статус";
            btnRefresh.FlatStyle = FlatStyle.Flat;
            btnRefresh.FlatAppearance.BorderColor = _borderColor;
            btnRefresh.BackColor = _bgColor;
            btnRefresh.ForeColor = _textPrimary;
            btnRefresh.Font = new Font("Segoe UI", 8.8f);
            btnRefresh.Cursor = Cursors.Hand;
            btnRefresh.AutoSize = true;
            btnRefresh.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            btnRefresh.Padding = new Padding(S(10), S(4), S(10), S(4));
            btnRefresh.Anchor = AnchorStyles.Right;
            btnRefresh.Margin = new Padding(S(6), S(2), 0, S(2));
            btnRefresh.Click += delegate { RefreshEnvironmentChecks(); };

            chkGrid.Controls.Add(_lblChkNode, 0, 0);
            chkGrid.Controls.Add(_lblChkNpm, 1, 0);
            chkGrid.Controls.Add(_lblChkBrowser, 2, 0);
            chkGrid.Controls.Add(_lblChkEnv, 0, 1);
            chkGrid.SetColumnSpan(_lblChkEnv, 2);
            chkGrid.Controls.Add(btnRefresh, 2, 1);
            chkCard.Controls.Add(chkGrid);

            // Row 2: Live log
            Panel logCard = CreateCard(10);
            logCard.Dock = DockStyle.Fill;
            logCard.Margin = new Padding(0, 0, 0, S(8));

            TableLayoutPanel logGrid = new TableLayoutPanel();
            logGrid.Dock = DockStyle.Fill;
            logGrid.ColumnCount = 1;
            logGrid.RowCount = 2;
            logGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            logGrid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            logGrid.RowStyles.Add(new RowStyle(SizeType.Percent, 100));

            Label lblLogTitle = new Label();
            lblLogTitle.Text = "Журнал работы (логи парсера и Telegram-бота)";
            lblLogTitle.Font = new Font("Segoe UI", 9f, FontStyle.Bold);
            lblLogTitle.ForeColor = _textMuted;
            lblLogTitle.AutoSize = true;
            lblLogTitle.Dock = DockStyle.Fill;
            lblLogTitle.Margin = new Padding(0, 0, 0, S(6));

            _txtLog = new TextBox();
            _txtLog.Dock = DockStyle.Fill;
            _txtLog.Multiline = true;
            _txtLog.ReadOnly = true;
            _txtLog.ScrollBars = ScrollBars.Vertical;
            _txtLog.BackColor = Color.FromArgb(20, 24, 31);
            _txtLog.ForeColor = Color.FromArgb(224, 232, 240);
            _txtLog.BorderStyle = BorderStyle.None;
            _txtLog.Font = new Font("Consolas", 9.2f, FontStyle.Regular);
            _txtLog.Margin = new Padding(0);

            logGrid.Controls.Add(lblLogTitle, 0, 0);
            logGrid.Controls.Add(_txtLog, 0, 1);
            logCard.Controls.Add(logGrid);

            // Row 3: Utility buttons
            FlowLayoutPanel bottomBar = new FlowLayoutPanel();
            bottomBar.Dock = DockStyle.Fill;
            bottomBar.AutoSize = true;
            bottomBar.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            bottomBar.FlowDirection = FlowDirection.LeftToRight;
            bottomBar.WrapContents = true;
            bottomBar.Padding = new Padding(0, S(4), 0, 0);
            bottomBar.Margin = new Padding(0);

            Button btnDiag = MakeToolButton("Диагностика Zalo");
            btnDiag.Click += OnRunDiagnostics;

            Button btnOpenData = MakeToolButton("Открыть папку data");
            btnOpenData.Click += delegate
            {
                Directory.CreateDirectory(_dataDir);
                Process.Start("explorer.exe", _dataDir);
            };

            Button btnShortcut = MakeToolButton("Ярлык на Рабочий стол");
            btnShortcut.Click += OnCreateDesktopShortcut;

            Button btnClearLog = MakeToolButton("Очистить лог");
            btnClearLog.Click += delegate { _txtLog.Clear(); };

            Button btnTray = MakeToolButton("В трей");
            btnTray.Click += delegate { HideToTray(); };

            bottomBar.Controls.Add(btnDiag);
            bottomBar.Controls.Add(btnOpenData);
            bottomBar.Controls.Add(btnShortcut);
            bottomBar.Controls.Add(btnClearLog);
            bottomBar.Controls.Add(btnTray);

            root.Controls.Add(_statusBanner, 0, 0);
            root.Controls.Add(chkCard, 0, 1);
            root.Controls.Add(logCard, 0, 2);
            root.Controls.Add(bottomBar, 0, 3);

            page.Controls.Add(root);
        }

        private Label MakeCheckLabel(string text)
        {
            Label lbl = new Label();
            lbl.Text = text;
            lbl.Font = new Font("Segoe UI", 9.2f, FontStyle.Regular);
            lbl.AutoSize = true;
            lbl.Dock = DockStyle.Fill;
            lbl.TextAlign = ContentAlignment.MiddleLeft;
            lbl.Padding = new Padding(0, S(3), S(8), S(3));
            lbl.Margin = new Padding(0);
            return lbl;
        }

        private Button MakeToolButton(string text)
        {
            Button btn = new Button();
            btn.Text = text;
            btn.AutoSize = true;
            btn.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            btn.MinimumSize = new Size(0, S(32));
            btn.Padding = new Padding(S(10), S(4), S(10), S(4));
            btn.FlatStyle = FlatStyle.Flat;
            btn.FlatAppearance.BorderColor = _borderColor;
            btn.BackColor = _cardColor;
            btn.ForeColor = _textPrimary;
            btn.Font = new Font("Segoe UI", 8.8f);
            btn.Margin = new Padding(0, 0, S(8), S(6));
            btn.Cursor = Cursors.Hand;
            return btn;
        }

        private void BuildSettingsTab(TabPage page)
        {
            Panel card = CreateCard(18);
            card.Dock = DockStyle.Fill;
            card.AutoScroll = true;

            TableLayoutPanel grid = new TableLayoutPanel();
            grid.Dock = DockStyle.Top;
            grid.AutoSize = true;
            grid.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            grid.ColumnCount = 2;
            grid.RowCount = 9;
            grid.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            grid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));

            for (int r = 0; r < 9; r++)
            {
                grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            }

            _txtBotToken = new TextBox();
            _txtForumChatId = new TextBox();
            _txtMarkerEmoji = new TextBox();
            _cmbCity = new ComboBox();
            _cmbCity.Items.AddRange(new object[] { "Nha Trang", "Da Nang", "Ho Chi Minh City", "Hanoi", "Phu Quoc", "Hoi An", "Vung Tau", "Da Lat" });
            _numBatchIdle = new NumericUpDown();
            _numBatchIdle.Minimum = 5;
            _numBatchIdle.Maximum = 300;
            _numBatchIdle.Value = 45;
            _chkHeadless = new CheckBox();
            _chkHeadless.Text = "Скрывать окно браузера (рекомендуется оставлять выключенным для QR)";
            _chkHeadless.AutoSize = true;
            _chkImportHistory = new CheckBox();
            _chkImportHistory.Text = "Импортировать последние ~25 старых сообщений при первом добавлении чата";
            _chkImportHistory.AutoSize = true;

            AddSettingRow(grid, 0, "Telegram Bot Token *:", _txtBotToken);
            AddSettingRow(grid, 1, "ID группы-форума (-100...) *:", _txtForumChatId);
            AddSettingRow(grid, 2, "Метка чатов в Zalo:", _txtMarkerEmoji);
            AddSettingRow(grid, 3, "Город по умолчанию:", _cmbCity);
            AddSettingRow(grid, 4, "Ожидание склейки пачки (сек):", _numBatchIdle);
            AddSettingRow(grid, 5, "Режим браузера:", _chkHeadless);
            AddSettingRow(grid, 6, "Импорт истории:", _chkImportHistory);

            FlowLayoutPanel saveBar = new FlowLayoutPanel();
            saveBar.Dock = DockStyle.Fill;
            saveBar.AutoSize = true;
            saveBar.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            saveBar.WrapContents = true;
            saveBar.Padding = new Padding(0, S(10), 0, S(6));
            saveBar.Margin = new Padding(0);

            Button btnSave = new Button();
            btnSave.Text = "💾 Сохранить настройки в .env";
            btnSave.AutoSize = true;
            btnSave.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            btnSave.MinimumSize = new Size(0, S(36));
            btnSave.Padding = new Padding(S(14), S(6), S(14), S(6));
            btnSave.Margin = new Padding(0, 0, S(10), S(6));
            btnSave.FlatStyle = FlatStyle.Flat;
            btnSave.FlatAppearance.BorderSize = 0;
            btnSave.BackColor = _blue;
            btnSave.ForeColor = Color.White;
            btnSave.Font = new Font("Segoe UI", 9.8f, FontStyle.Bold);
            btnSave.Cursor = Cursors.Hand;
            btnSave.Click += OnSaveSettingsClicked;

            Button btnOpenEnv = MakeToolButton("Открыть .env в Блокноте");
            btnOpenEnv.MinimumSize = new Size(0, S(36));
            btnOpenEnv.Click += delegate
            {
                if (!File.Exists(_envPath) && File.Exists(_envExamplePath))
                {
                    File.Copy(_envExamplePath, _envPath);
                }
                if (File.Exists(_envPath))
                {
                    Process.Start("notepad.exe", _envPath);
                }
            };

            _lblSettingsSaved = new Label();
            _lblSettingsSaved.Text = "";
            _lblSettingsSaved.ForeColor = _green;
            _lblSettingsSaved.AutoSize = true;
            _lblSettingsSaved.Anchor = AnchorStyles.Left;
            _lblSettingsSaved.Margin = new Padding(S(6), S(8), 0, S(6));

            saveBar.Controls.Add(btnSave);
            saveBar.Controls.Add(btnOpenEnv);
            saveBar.Controls.Add(_lblSettingsSaved);

            grid.Controls.Add(saveBar, 0, 7);
            grid.SetColumnSpan(saveBar, 2);

            Label hint = new Label();
            hint.AutoSize = true;
            hint.Dock = DockStyle.Fill;
            hint.Padding = new Padding(0, S(8), 0, S(4));
            hint.ForeColor = _textMuted;
            hint.Font = new Font("Segoe UI", 8.8f);
            hint.Text = "Подсказка: звёздочкой (*) отмечены обязательные поля.\r\n"
                      + "• Токен выдаёт @BotFather (отключите Group Privacy в Bot Settings).\r\n"
                      + "• Группа в Telegram должна быть закрытой с включёнными «Темы» (Topics), бот — администратор.\r\n"
                      + "• Объявления копируются 1-в-1 (текст, форматирование, фото и видео) со ссылкой на Google Maps и кнопкой «Пост для клиента».";
            grid.Controls.Add(hint, 0, 8);
            grid.SetColumnSpan(hint, 2);

            card.Controls.Add(grid);
            page.Controls.Add(card);
        }

        private void AddSettingRow(TableLayoutPanel grid, int row, string labelText, Control control)
        {
            Label lbl = new Label();
            lbl.Text = labelText;
            lbl.AutoSize = true;
            lbl.Anchor = AnchorStyles.Left;
            lbl.Margin = new Padding(0, S(6), S(14), S(6));
            lbl.Font = new Font("Segoe UI", 9.4f);

            if (control is CheckBox)
            {
                control.AutoSize = true;
                control.Dock = DockStyle.Fill;
                control.Margin = new Padding(0, S(6), 0, S(6));
            }
            else
            {
                control.Dock = DockStyle.Fill;
                control.Margin = new Padding(0, S(5), 0, S(5));
            }
            control.Font = new Font("Segoe UI", 9.5f);

            grid.Controls.Add(lbl, 0, row);
            grid.Controls.Add(control, 1, row);
        }

        private void BuildInstallTab(TabPage page)
        {
            TableLayoutPanel root = new TableLayoutPanel();
            root.Dock = DockStyle.Fill;
            root.ColumnCount = 1;
            root.RowCount = 4;
            root.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.Percent, 100));

            Panel statusCard = CreateCard(14);
            statusCard.Dock = DockStyle.Fill;
            statusCard.AutoSize = true;
            statusCard.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            statusCard.Margin = new Padding(0, 0, 0, S(10));

            TableLayoutPanel stGrid = new TableLayoutPanel();
            stGrid.Dock = DockStyle.Fill;
            stGrid.AutoSize = true;
            stGrid.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            stGrid.ColumnCount = 2;
            stGrid.RowCount = 2;
            stGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50));
            stGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50));
            stGrid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            stGrid.RowStyles.Add(new RowStyle(SizeType.AutoSize));

            _lblInstNode = MakeCheckLabel("Node.js LTS: ...");
            _lblInstNpm = MakeCheckLabel("Зависимости npm: ...");
            _lblInstBrowser = MakeCheckLabel("Chromium (.\\browsers): ...");

            stGrid.Controls.Add(_lblInstNode, 0, 0);
            stGrid.Controls.Add(_lblInstNpm, 1, 0);
            stGrid.Controls.Add(_lblInstBrowser, 0, 1);
            stGrid.SetColumnSpan(_lblInstBrowser, 2);
            statusCard.Controls.Add(stGrid);

            Panel actionCard = CreateCard(14);
            actionCard.Dock = DockStyle.Fill;
            actionCard.AutoSize = true;
            actionCard.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            actionCard.Margin = new Padding(0, 0, 0, S(8));

            FlowLayoutPanel actionFlow = new FlowLayoutPanel();
            actionFlow.Dock = DockStyle.Fill;
            actionFlow.AutoSize = true;
            actionFlow.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            actionFlow.WrapContents = true;
            actionFlow.Margin = new Padding(0);

            _btnInstallAll = new Button();
            _btnInstallAll.Text = "⚡ Установить / Обновить всё";
            _btnInstallAll.AutoSize = true;
            _btnInstallAll.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            _btnInstallAll.MinimumSize = new Size(0, S(40));
            _btnInstallAll.Padding = new Padding(S(16), S(8), S(16), S(8));
            _btnInstallAll.Margin = new Padding(0, 0, S(12), S(6));
            _btnInstallAll.FlatStyle = FlatStyle.Flat;
            _btnInstallAll.FlatAppearance.BorderSize = 0;
            _btnInstallAll.BackColor = _green;
            _btnInstallAll.ForeColor = Color.White;
            _btnInstallAll.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
            _btnInstallAll.Cursor = Cursors.Hand;
            _btnInstallAll.Click += OnInstallAllClicked;

            _btnGitPull = new Button();
            _btnGitPull.Text = "🔄 Обновить из Git";
            _btnGitPull.AutoSize = true;
            _btnGitPull.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            _btnGitPull.MinimumSize = new Size(0, S(40));
            _btnGitPull.Padding = new Padding(S(16), S(8), S(16), S(8));
            _btnGitPull.Margin = new Padding(0, 0, S(12), S(6));
            _btnGitPull.FlatStyle = FlatStyle.Flat;
            _btnGitPull.FlatAppearance.BorderColor = _borderColor;
            _btnGitPull.BackColor = _blue;
            _btnGitPull.ForeColor = Color.White;
            _btnGitPull.Font = new Font("Segoe UI", 9.6f, FontStyle.Bold);
            _btnGitPull.Cursor = Cursors.Hand;
            _btnGitPull.Click += OnGitPullClicked;

            _btnBuildZip = new Button();
            _btnBuildZip.Text = "📦 Собрать ZIP для передачи";
            _btnBuildZip.AutoSize = true;
            _btnBuildZip.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            _btnBuildZip.MinimumSize = new Size(0, S(40));
            _btnBuildZip.Padding = new Padding(S(16), S(8), S(16), S(8));
            _btnBuildZip.Margin = new Padding(0, 0, 0, S(6));
            _btnBuildZip.FlatStyle = FlatStyle.Flat;
            _btnBuildZip.FlatAppearance.BorderColor = _borderColor;
            _btnBuildZip.BackColor = _bgColor;
            _btnBuildZip.ForeColor = _textPrimary;
            _btnBuildZip.Font = new Font("Segoe UI", 9.6f, FontStyle.Bold);
            _btnBuildZip.Cursor = Cursors.Hand;
            _btnBuildZip.Click += OnBuildZipClicked;

            actionFlow.Controls.Add(_btnInstallAll);
            actionFlow.Controls.Add(_btnGitPull);
            actionFlow.Controls.Add(_btnBuildZip);
            actionCard.Controls.Add(actionFlow);

            _progressBar = new ProgressBar();
            _progressBar.Dock = DockStyle.Fill;
            _progressBar.Height = S(22);
            _progressBar.Margin = new Padding(0, S(2), 0, S(8));
            _progressBar.Style = ProgressBarStyle.Blocks;

            Panel logCard = CreateCard(10);
            logCard.Dock = DockStyle.Fill;

            TableLayoutPanel instLogGrid = new TableLayoutPanel();
            instLogGrid.Dock = DockStyle.Fill;
            instLogGrid.ColumnCount = 1;
            instLogGrid.RowCount = 2;
            instLogGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            instLogGrid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            instLogGrid.RowStyles.Add(new RowStyle(SizeType.Percent, 100));

            Label lblInstLog = new Label();
            lblInstLog.Text = "Лог установки / упаковки";
            lblInstLog.AutoSize = true;
            lblInstLog.Dock = DockStyle.Fill;
            lblInstLog.Margin = new Padding(0, 0, 0, S(6));
            lblInstLog.ForeColor = _textMuted;
            lblInstLog.Font = new Font("Segoe UI", 8.8f, FontStyle.Bold);

            _txtInstallLog = new TextBox();
            _txtInstallLog.Dock = DockStyle.Fill;
            _txtInstallLog.Multiline = true;
            _txtInstallLog.ReadOnly = true;
            _txtInstallLog.ScrollBars = ScrollBars.Vertical;
            _txtInstallLog.BackColor = Color.FromArgb(20, 24, 31);
            _txtInstallLog.ForeColor = Color.FromArgb(224, 232, 240);
            _txtInstallLog.BorderStyle = BorderStyle.None;
            _txtInstallLog.Font = new Font("Consolas", 9.2f);
            _txtInstallLog.Margin = new Padding(0);

            instLogGrid.Controls.Add(lblInstLog, 0, 0);
            instLogGrid.Controls.Add(_txtInstallLog, 0, 1);
            logCard.Controls.Add(instLogGrid);

            root.Controls.Add(statusCard, 0, 0);
            root.Controls.Add(actionCard, 0, 1);
            root.Controls.Add(_progressBar, 0, 2);
            root.Controls.Add(logCard, 0, 3);

            page.Controls.Add(root);
        }

        private Icon CreateStatusTrayIcon(Color color)
        {
            Bitmap bmp = new Bitmap(16, 16);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);
                using (Brush b = new SolidBrush(color))
                {
                    g.FillEllipse(b, 1, 1, 14, 14);
                }
                using (Pen p = new Pen(Color.White, 1.5f))
                {
                    g.DrawEllipse(p, 2, 2, 12, 12);
                }
            }
            IntPtr hIcon = bmp.GetHicon();
            Icon cloned = (Icon)Icon.FromHandle(hIcon).Clone();
            NativeMethods.DestroyIcon(hIcon);
            bmp.Dispose();
            return cloned;
        }

        private void SetupTray()
        {
            _iconRunning = CreateStatusTrayIcon(_green);
            _iconStopped = CreateStatusTrayIcon(Color.FromArgb(148, 163, 184));

            ContextMenuStrip menu = new ContextMenuStrip();
            ToolStripMenuItem openItem = new ToolStripMenuItem("Открыть окно");
            openItem.Click += delegate { RestoreFromTray(); };

            _trayToggleItem = new ToolStripMenuItem("Включить парсер");
            _trayToggleItem.Click += OnToggleClicked;

            ToolStripMenuItem exitItem = new ToolStripMenuItem("Выход");
            exitItem.Click += delegate
            {
                _forceExit = true;
                StopParser();
                this.Close();
            };

            menu.Items.Add(openItem);
            menu.Items.Add(_trayToggleItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(exitItem);

            _trayIcon = new NotifyIcon();
            _trayIcon.ContextMenuStrip = menu;
            _trayIcon.Icon = _iconStopped;
            _trayIcon.Text = "Zalo → Telegram: остановлен";
            _trayIcon.Visible = true;
            _trayIcon.DoubleClick += delegate { RestoreFromTray(); };
        }

        private void HideToTray()
        {
            this.Hide();
            if (_trayIcon != null)
            {
                _trayIcon.ShowBalloonTip(
                    2000,
                    "Zalo → Telegram",
                    _isRunning ? "Парсер продолжает работать в фоне." : "Программа свёрнута в трей.",
                    ToolTipIcon.Info
                );
            }
        }

        private void RestoreFromTray()
        {
            this.Show();
            this.WindowState = FormWindowState.Normal;
            this.Activate();
        }

        private void OnMainFormClosing(object sender, FormClosingEventArgs e)
        {
            if (!_forceExit && _isRunning && e.CloseReason == CloseReason.UserClosing)
            {
                DialogResult res = MessageBox.Show(
                    "Парсер сейчас работает.\r\n\r\nНажмите «Да», чтобы свернуть в трей и продолжить работу.\r\nНажмите «Нет», чтобы остановить парсер и выйти.",
                    "Zalo → Telegram",
                    MessageBoxButtons.YesNoCancel,
                    MessageBoxIcon.Question
                );
                if (res == DialogResult.Cancel)
                {
                    e.Cancel = true;
                    return;
                }
                if (res == DialogResult.Yes)
                {
                    e.Cancel = true;
                    HideToTray();
                    return;
                }
            }

            StopParser();
            if (_uptimeTimer != null) _uptimeTimer.Stop();
            if (_trayIcon != null)
            {
                _trayIcon.Visible = false;
                _trayIcon.Dispose();
            }
            if (_iconRunning != null) _iconRunning.Dispose();
            if (_iconStopped != null) _iconStopped.Dispose();
            DisableAntiSleep();
        }

        private void EnableAntiSleep()
        {
            // Keep CPU & Wi-Fi awake while letting Windows turn off / blank the OLED screen natively.
            NativeMethods.SetThreadExecutionState(NativeMethods.ES_CONTINUOUS | NativeMethods.ES_SYSTEM_REQUIRED);

            try
            {
                if (_powerRequestHandle == IntPtr.Zero)
                {
                    NativeMethods.POWER_REQUEST_CONTEXT ctx = new NativeMethods.POWER_REQUEST_CONTEXT();
                    ctx.Version = NativeMethods.POWER_REQUEST_CONTEXT_VERSION;
                    ctx.Flags = NativeMethods.POWER_REQUEST_CONTEXT_SIMPLE_STRING;
                    ctx.SimpleReasonString = "Zalo -> Telegram realtor parser active";
                    IntPtr handle = NativeMethods.PowerCreateRequest(ref ctx);
                    if (handle != IntPtr.Zero && handle != new IntPtr(-1))
                    {
                        _powerRequestHandle = handle;
                    }
                }

                if (_powerRequestHandle != IntPtr.Zero && _powerRequestHandle != new IntPtr(-1))
                {
                    if (!_powerExecSet)
                    {
                        _powerExecSet = NativeMethods.PowerSetRequest(_powerRequestHandle, NativeMethods.PowerRequestExecutionRequired);
                    }
                    if (!_powerSystemSet)
                    {
                        _powerSystemSet = NativeMethods.PowerSetRequest(_powerRequestHandle, NativeMethods.PowerRequestSystemRequired);
                    }
                }
            }
            catch
            {
                // Fallback to SetThreadExecutionState if PowerCreateRequest is unavailable
            }
        }

        private void DisableAntiSleep()
        {
            try
            {
                if (_powerRequestHandle != IntPtr.Zero && _powerRequestHandle != new IntPtr(-1))
                {
                    if (_powerExecSet)
                    {
                        NativeMethods.PowerClearRequest(_powerRequestHandle, NativeMethods.PowerRequestExecutionRequired);
                        _powerExecSet = false;
                    }
                    if (_powerSystemSet)
                    {
                        NativeMethods.PowerClearRequest(_powerRequestHandle, NativeMethods.PowerRequestSystemRequired);
                        _powerSystemSet = false;
                    }
                    NativeMethods.CloseHandle(_powerRequestHandle);
                }
            }
            catch
            {
            }
            finally
            {
                _powerRequestHandle = IntPtr.Zero;
                _powerExecSet = false;
                _powerSystemSet = false;
                NativeMethods.SetThreadExecutionState(NativeMethods.ES_CONTINUOUS);
            }
        }

        private bool IsCommandAvailable(string cmd, string args)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = "cmd.exe";
                psi.Arguments = "/c " + cmd + " " + args;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                using (Process p = Process.Start(psi))
                {
                    if (p == null) return false;
                    bool finished = p.WaitForExit(4000);
                    if (!finished) { try { p.Kill(); } catch { } return false; }
                    return p.ExitCode == 0;
                }
            }
            catch
            {
                return false;
            }
        }

        private void SetCheckStatus(Label lbl, bool ok, string labelOk, string labelFail)
        {
            if (lbl == null) return;
            lbl.Text = (ok ? "✔  " : "✖  ") + (ok ? labelOk : labelFail);
            lbl.ForeColor = ok ? _green : _red;
        }

        private void RefreshEnvironmentChecks()
        {
            bool hasNode = IsCommandAvailable("node", "-v");
            bool hasNpm = Directory.Exists(Path.Combine(_rootDir, "node_modules"));
            bool hasBrowser = Directory.Exists(_browsersDir) && Directory.GetDirectories(_browsersDir).Length > 0;

            Dictionary<string, string> env = EnvStore.Read(_envPath);
            string token = EnvStore.Get(env, "TELEGRAM_BOT_TOKEN", "");
            string chatId = EnvStore.Get(env, "TELEGRAM_FORUM_CHAT_ID", "");
            bool hasEnv = token.Length > 10 && Regex.IsMatch(chatId, @"^-100\d+$");

            SetCheckStatus(_lblChkNode, hasNode, "Node.js установлен", "Node.js не найден");
            SetCheckStatus(_lblChkNpm, hasNpm, "Пакеты npm готовы", "Нужна установка npm");
            SetCheckStatus(_lblChkBrowser, hasBrowser, "Chromium готов", "Chromium не скачан");
            SetCheckStatus(_lblChkEnv, hasEnv, "Telegram настроен", "Заполните .env");

            SetCheckStatus(_lblInstNode, hasNode, "Node.js LTS установлен", "Node.js LTS не найден");
            SetCheckStatus(_lblInstNpm, hasNpm, "Зависимости npm установлены", "Зависимости npm не установлены");
            SetCheckStatus(_lblInstBrowser, hasBrowser, "Chromium (.\\browsers) готов", "Chromium (.\\browsers) не установлен");
        }

        private void LoadSettingsFromEnv()
        {
            Dictionary<string, string> env = EnvStore.Read(File.Exists(_envPath) ? _envPath : _envExamplePath);
            _txtBotToken.Text = EnvStore.Get(env, "TELEGRAM_BOT_TOKEN", "");
            _txtForumChatId.Text = EnvStore.Get(env, "TELEGRAM_FORUM_CHAT_ID", "");
            _txtMarkerEmoji.Text = EnvStore.Get(env, "MARKER_EMOJI", "🦭");
            _cmbCity.Text = EnvStore.Get(env, "DEFAULT_CITY", "Nha Trang");

            int batchSec;
            if (!int.TryParse(EnvStore.Get(env, "BATCH_IDLE_SEC", "45"), out batchSec))
            {
                batchSec = 45;
            }
            if (batchSec < _numBatchIdle.Minimum) batchSec = (int)_numBatchIdle.Minimum;
            if (batchSec > _numBatchIdle.Maximum) batchSec = (int)_numBatchIdle.Maximum;
            _numBatchIdle.Value = batchSec;

            string headless = EnvStore.Get(env, "BROWSER_HEADLESS", "false").ToLowerInvariant();
            _chkHeadless.Checked = (headless == "true" || headless == "1" || headless == "yes");

            string importHistory = EnvStore.Get(env, "IMPORT_HISTORY_ON_FIRST_SEEN", "false").ToLowerInvariant();
            _chkImportHistory.Checked = (importHistory == "true" || importHistory == "1" || importHistory == "yes");
        }

        private void OnSaveSettingsClicked(object sender, EventArgs e)
        {
            try
            {
                Dictionary<string, string> updates = new Dictionary<string, string>();
                updates["TELEGRAM_BOT_TOKEN"] = _txtBotToken.Text.Trim();
                updates["TELEGRAM_FORUM_CHAT_ID"] = _txtForumChatId.Text.Trim();
                updates["MARKER_EMOJI"] = _txtMarkerEmoji.Text.Trim().Length > 0 ? _txtMarkerEmoji.Text.Trim() : "🦭";
                updates["DEFAULT_CITY"] = _cmbCity.Text.Trim().Length > 0 ? _cmbCity.Text.Trim() : "Nha Trang";
                updates["BATCH_IDLE_SEC"] = ((int)_numBatchIdle.Value).ToString();
                updates["BROWSER_HEADLESS"] = _chkHeadless.Checked ? "true" : "false";
                updates["IMPORT_HISTORY_ON_FIRST_SEEN"] = _chkImportHistory.Checked ? "true" : "false";

                EnvStore.SaveUpdates(_envPath, _envExamplePath, updates);
                _lblSettingsSaved.Text = "✔ Сохранено (" + DateTime.Now.ToString("HH:mm:ss") + ")";
                _lblSettingsSaved.ForeColor = _green;
                RefreshEnvironmentChecks();
            }
            catch (Exception ex)
            {
                _lblSettingsSaved.Text = "Ошибка: " + ex.Message;
                _lblSettingsSaved.ForeColor = _red;
            }
        }

        private void AppendLog(TextBox box, string line)
        {
            if (box == null || box.IsDisposed || string.IsNullOrEmpty(line)) return;
            if (box.InvokeRequired)
            {
                box.BeginInvoke(new Action<TextBox, string>(AppendLog), box, line);
                return;
            }
            if (box.TextLength > 60000)
            {
                box.Text = box.Text.Substring(box.TextLength - 30000);
            }
            box.AppendText("[" + DateTime.Now.ToString("HH:mm:ss") + "] " + line + Environment.NewLine);
        }

        private void UpdateUiState(bool running)
        {
            _isRunning = running;
            if (running)
            {
                _lblStatusDot.ForeColor = _green;
                _lblStatusTitle.Text = "РАБОТАЕТ";
                _lblStatusTitle.ForeColor = _green;
                _btnToggle.Text = "■  ВЫКЛЮЧИТЬ ПАРСЕР";
                _btnToggle.BackColor = _red;
                if (_trayIcon != null)
                {
                    _trayIcon.Icon = _iconRunning;
                    _trayIcon.Text = "Zalo → Telegram: РАБОТАЕТ";
                }
                if (_trayToggleItem != null) _trayToggleItem.Text = "Выключить парсер";
                EnableAntiSleep();
            }
            else
            {
                _lblStatusDot.ForeColor = _red;
                _lblStatusTitle.Text = "ОСТАНОВЛЕН";
                _lblStatusTitle.ForeColor = _textPrimary;
                _lblStatusSub.Text = "Анти-сон выключен. Нажмите «Включить парсер» для запуска.";
                _btnToggle.Text = "▶  ВКЛЮЧИТЬ ПАРСЕР";
                _btnToggle.BackColor = _green;
                if (_trayIcon != null)
                {
                    _trayIcon.Icon = _iconStopped;
                    _trayIcon.Text = "Zalo → Telegram: остановлен";
                }
                if (_trayToggleItem != null) _trayToggleItem.Text = "Включить парсер";
                DisableAntiSleep();
            }
        }

        private void OnUptimeTick(object sender, EventArgs e)
        {
            if (!_isRunning) return;
            // Держим анти-сон активным каждые 30 секунд
            TimeSpan elapsed = DateTime.UtcNow - _startedAtUtc;
            _lblStatusSub.Text = string.Format(
                "Время работы: {0:00}:{1:00}:{2:00}  •  Анти-сон Windows активен (экран может гаснуть)",
                (int)elapsed.TotalHours,
                elapsed.Minutes,
                elapsed.Seconds
            );
            if (((int)elapsed.TotalSeconds) % 30 == 0)
            {
                EnableAntiSleep();
            }
        }

        private void OnToggleClicked(object sender, EventArgs e)
        {
            if (_isInstalling)
            {
                MessageBox.Show("Дождитесь завершения установки.", "Zalo → Telegram", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            if (_isRunning)
            {
                StopParser();
            }
            else
            {
                StartParser();
            }
        }

        private void StartParser()
        {
            RefreshEnvironmentChecks();
            if (!Directory.Exists(Path.Combine(_rootDir, "node_modules")) || !Directory.Exists(_browsersDir))
            {
                MessageBox.Show(
                    "Не установлены зависимости или Chromium.\r\nПерейдите на вкладку «Установка и ZIP» и нажмите «Установить / Обновить всё».",
                    "Нужна установка",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning
                );
                _tabs.SelectedIndex = 2;
                return;
            }

            Dictionary<string, string> env = EnvStore.Read(_envPath);
            string token = EnvStore.Get(env, "TELEGRAM_BOT_TOKEN", "");
            string chatId = EnvStore.Get(env, "TELEGRAM_FORUM_CHAT_ID", "");
            if (token.Length < 10 || !Regex.IsMatch(chatId, @"^-100\d+$"))
            {
                MessageBox.Show(
                    "Сначала заполните TELEGRAM_BOT_TOKEN и TELEGRAM_FORUM_CHAT_ID (начинается с -100) во вкладке «Настройки».",
                    "Нужна настройка Telegram",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning
                );
                _tabs.SelectedIndex = 1;
                return;
            }

            lock (_procLock)
            {
                if (_parserProcess != null && !_parserProcess.HasExited) return;

                try
                {
                    Directory.CreateDirectory(_dataDir);
                    ProcessStartInfo psi = new ProcessStartInfo();
                    psi.FileName = "node";
                    psi.Arguments = "--no-warnings src/index.js";
                    psi.WorkingDirectory = _rootDir;
                    psi.UseShellExecute = false;
                    psi.CreateNoWindow = true;
                    psi.RedirectStandardOutput = true;
                    psi.RedirectStandardError = true;
                    psi.StandardOutputEncoding = Encoding.UTF8;
                    psi.StandardErrorEncoding = Encoding.UTF8;
                    psi.EnvironmentVariables["PLAYWRIGHT_BROWSERS_PATH"] = _browsersDir;

                    Process proc = new Process();
                    proc.StartInfo = psi;
                    proc.EnableRaisingEvents = true;
                    proc.OutputDataReceived += delegate(object s, DataReceivedEventArgs ev)
                    {
                        if (ev.Data != null) AppendLog(_txtLog, ev.Data);
                    };
                    proc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs ev)
                    {
                        if (ev.Data != null) AppendLog(_txtLog, "[ERR] " + ev.Data);
                    };
                    proc.Exited += delegate
                    {
                        if (!this.IsDisposed)
                        {
                            this.BeginInvoke(new Action(delegate
                            {
                                if (_isRunning)
                                {
                                    AppendLog(_txtLog, "Процесс парсера завершился.");
                                    UpdateUiState(false);
                                }
                            }));
                        }
                    };

                    AppendLog(_txtLog, "Запуск парсера...");
                    proc.Start();
                    proc.BeginOutputReadLine();
                    proc.BeginErrorReadLine();

                    _parserProcess = proc;
                    _startedAtUtc = DateTime.UtcNow;
                    UpdateUiState(true);
                }
                catch (Exception ex)
                {
                    AppendLog(_txtLog, "[ОШИБКА ЗАПУСКА] " + ex.Message);
                    MessageBox.Show("Не удалось запустить Node.js:\r\n" + ex.Message, "Ошибка", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    UpdateUiState(false);
                }
            }
        }

        private void StopParser()
        {
            Process procToKill = null;
            lock (_procLock)
            {
                if (_parserProcess != null)
                {
                    procToKill = _parserProcess;
                    _parserProcess = null;
                }
            }

            if (procToKill != null)
            {
                try
                {
                    if (!procToKill.HasExited)
                    {
                        int pid = procToKill.Id;
                        ProcessStartInfo killer = new ProcessStartInfo("taskkill", "/PID " + pid + " /T /F");
                        killer.UseShellExecute = false;
                        killer.CreateNoWindow = true;
                        using (Process kp = Process.Start(killer))
                        {
                            if (kp != null) kp.WaitForExit(5000);
                        }
                    }
                }
                catch { }
                finally
                {
                    try { procToKill.Dispose(); } catch { }
                }
                AppendLog(_txtLog, "Парсер остановлен, дочерний браузер закрыт.");
            }

            UpdateUiState(false);
        }

        private void OnRunDiagnostics(object sender, EventArgs e)
        {
            if (_isRunning)
            {
                MessageBox.Show("Сначала выключите парсер, чтобы диагностика не мешала сессии Zalo.", "Диагностика Zalo", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            AppendLog(_txtLog, "Запускаю диагностику Zalo Web...");
            Task.Run(delegate
            {
                RunStreamingCommand("node", "--no-warnings src/zalo-diagnostics.js", _txtLog, true);
            });
        }

        private void OnCreateDesktopShortcut(object sender, EventArgs e)
        {
            try
            {
                string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                string shortcutPath = Path.Combine(desktop, "Zalo Telegram Риэлтор.lnk");
                string exePath = Application.ExecutablePath;
                string icoPath = Path.Combine(_rootDir, "gui", "app.ico");

                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                object shell = Activator.CreateInstance(shellType);
                object shortcut = shellType.InvokeMember(
                    "CreateShortcut",
                    System.Reflection.BindingFlags.InvokeMethod,
                    null,
                    shell,
                    new object[] { shortcutPath }
                );
                Type scType = shortcut.GetType();
                scType.InvokeMember("TargetPath", System.Reflection.BindingFlags.SetProperty, null, shortcut, new object[] { exePath });
                scType.InvokeMember("WorkingDirectory", System.Reflection.BindingFlags.SetProperty, null, shortcut, new object[] { _rootDir });
                scType.InvokeMember("Description", System.Reflection.BindingFlags.SetProperty, null, shortcut, new object[] { "Zalo -> Telegram Помощник риэлтора" });
                if (File.Exists(icoPath))
                {
                    scType.InvokeMember("IconLocation", System.Reflection.BindingFlags.SetProperty, null, shortcut, new object[] { icoPath });
                }
                scType.InvokeMember("Save", System.Reflection.BindingFlags.InvokeMethod, null, shortcut, null);

                MessageBox.Show("Ярлык создан на Рабочем столе!", "Готово", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            catch (Exception ex)
            {
                MessageBox.Show("Не удалось создать ярлык:\r\n" + ex.Message, "Ошибка", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private int RunStreamingCommand(string fileName, string args, TextBox logBox, bool useBrowsersEnv)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = fileName;
                psi.Arguments = args;
                psi.WorkingDirectory = _rootDir;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.StandardOutputEncoding = Encoding.UTF8;
                psi.StandardErrorEncoding = Encoding.UTF8;
                if (useBrowsersEnv)
                {
                    psi.EnvironmentVariables["PLAYWRIGHT_BROWSERS_PATH"] = _browsersDir;
                }

                using (Process p = new Process())
                {
                    p.StartInfo = psi;
                    p.OutputDataReceived += delegate(object s, DataReceivedEventArgs ev)
                    {
                        if (ev.Data != null) AppendLog(logBox, ev.Data);
                    };
                    p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs ev)
                    {
                        if (ev.Data != null) AppendLog(logBox, ev.Data);
                    };
                    p.Start();
                    p.BeginOutputReadLine();
                    p.BeginErrorReadLine();
                    p.WaitForExit();
                    return p.ExitCode;
                }
            }
            catch (Exception ex)
            {
                AppendLog(logBox, "[ОШИБКА] " + ex.Message);
                return -1;
            }
        }

        private void SetProgress(int value)
        {
            if (_progressBar.InvokeRequired)
            {
                _progressBar.BeginInvoke(new Action<int>(SetProgress), value);
                return;
            }
            if (value < 0) value = 0;
            if (value > 100) value = 100;
            _progressBar.Value = value;
        }

        private void OnInstallAllClicked(object sender, EventArgs e)
        {
            if (_isInstalling) return;
            if (_isRunning)
            {
                MessageBox.Show("Сначала выключите парсер перед обновлением.", "Установка", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            _isInstalling = true;
            _btnInstallAll.Enabled = false;
            _btnBuildZip.Enabled = false;
            _txtInstallLog.Clear();
            SetProgress(5);

            Task.Run(delegate
            {
                try
                {
                    AppendLog(_txtInstallLog, "=== Шаг 1/3: Проверка Node.js ===");
                    if (!IsCommandAvailable("node", "-v"))
                    {
                        AppendLog(_txtInstallLog, "Node.js не найден. Пробую установить через winget...");
                        int rcNode = RunStreamingCommand("winget", "install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements", _txtInstallLog, false);
                        if (rcNode != 0)
                        {
                            AppendLog(_txtInstallLog, "Не удалось автоматически установить Node.js. Скачайте LTS с https://nodejs.org/");
                            return;
                        }
                        string machinePath = Environment.GetEnvironmentVariable("Path", EnvironmentVariableTarget.Machine) ?? "";
                        string userPath = Environment.GetEnvironmentVariable("Path", EnvironmentVariableTarget.User) ?? "";
                        Environment.SetEnvironmentVariable("Path", machinePath + ";" + userPath);
                    }
                    else
                    {
                        AppendLog(_txtInstallLog, "Node.js уже установлен.");
                    }
                    SetProgress(30);

                    AppendLog(_txtInstallLog, "=== Шаг 2/3: Установка npm-зависимостей ===");
                    int rcNpm = RunStreamingCommand("cmd.exe", "/c npm install", _txtInstallLog, false);
                    if (rcNpm != 0)
                    {
                        AppendLog(_txtInstallLog, "[ОШИБКА] npm install завершился с кодом " + rcNpm);
                        return;
                    }
                    SetProgress(65);

                    AppendLog(_txtInstallLog, "=== Шаг 3/3: Установка Chromium внутрь .\\browsers ===");
                    int rcBr = RunStreamingCommand("cmd.exe", "/c npx playwright install chromium", _txtInstallLog, true);
                    if (rcBr != 0)
                    {
                        AppendLog(_txtInstallLog, "[ОШИБКА] Не удалось скачать Chromium (код " + rcBr + ").");
                        return;
                    }

                    if (!File.Exists(_envPath) && File.Exists(_envExamplePath))
                    {
                        File.Copy(_envExamplePath, _envPath);
                        AppendLog(_txtInstallLog, "Создан файл .env из .env.example.");
                    }

                    SetProgress(100);
                    AppendLog(_txtInstallLog, "=== ГОТОВО! Заполните вкладку «Настройки» и нажмите «ВКЛЮЧИТЬ ПАРСЕР». ===");
                }
                finally
                {
                    this.BeginInvoke(new Action(delegate
                    {
                        _isInstalling = false;
                        _btnInstallAll.Enabled = true;
                        _btnGitPull.Enabled = true;
                        _btnBuildZip.Enabled = true;
                        RefreshEnvironmentChecks();
                        LoadSettingsFromEnv();
                    }));
                }
            });
        }

        private string GetGitHeadHash()
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = "git";
                psi.Arguments = "rev-parse HEAD";
                psi.WorkingDirectory = _rootDir;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                using (Process p = Process.Start(psi))
                {
                    string outText = p.StandardOutput.ReadToEnd().Trim();
                    p.WaitForExit(5000);
                    return p.ExitCode == 0 ? outText : "";
                }
            }
            catch
            {
                return "";
            }
        }

        private void OnGitPullClicked(object sender, EventArgs e)
        {
            if (_isInstalling) return;
            if (!Directory.Exists(Path.Combine(_rootDir, ".git")))
            {
                MessageBox.Show(
                    "Эта папка ещё не подключена к Git.\r\n\r\nВыполните один раз:\r\ngit clone <URL-репозитория>",
                    "Обновление из Git",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information
                );
                return;
            }
            if (!IsCommandAvailable("git", "--version"))
            {
                MessageBox.Show(
                    "Git не найден на этом компьютере.\r\nУстановите Git for Windows (git-scm.com) и попробуйте снова.",
                    "Обновление из Git",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning
                );
                return;
            }

            _isInstalling = true;
            _btnInstallAll.Enabled = false;
            _btnGitPull.Enabled = false;
            _btnBuildZip.Enabled = false;
            AppendLog(_txtInstallLog, "=== Обновляю проект из Git (git pull --ff-only) ===");

            Task.Run(delegate
            {
                try
                {
                    string pkgPath = Path.Combine(_rootDir, "package.json");
                    string pkgBefore = File.Exists(pkgPath) ? File.ReadAllText(pkgPath, Encoding.UTF8) : "";
                    string headBefore = GetGitHeadHash();

                    int rc = RunStreamingCommand("git", "pull --ff-only", _txtInstallLog, false);
                    if (rc != 0)
                    {
                        AppendLog(_txtInstallLog, "[ERR] git pull завершился с кодом " + rc);
                        this.BeginInvoke(new Action(delegate
                        {
                            MessageBox.Show(
                                "Не удалось обновиться из Git (код " + rc + ").\r\nПодробности — в логе ниже.",
                                "Обновление из Git",
                                MessageBoxButtons.OK,
                                MessageBoxIcon.Warning
                            );
                        }));
                        return;
                    }

                    string headAfter = GetGitHeadHash();
                    string pkgAfter = File.Exists(pkgPath) ? File.ReadAllText(pkgPath, Encoding.UTF8) : "";
                    if (pkgBefore != pkgAfter)
                    {
                        AppendLog(_txtInstallLog, "package.json изменился — запускаю npm install...");
                        RunStreamingCommand("cmd.exe", "/c npm install --no-audit --no-fund", _txtInstallLog, false);
                    }

                    string msg = (headBefore != "" && headBefore == headAfter)
                        ? "Уже установлена последняя версия."
                        : "Обновление загружено! Перезапустите ZaloRealtor.exe (и парсер), чтобы применить изменения.";
                    AppendLog(_txtInstallLog, "[OK] " + msg);
                    this.BeginInvoke(new Action(delegate
                    {
                        MessageBox.Show(msg, "Обновление из Git", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }));
                }
                finally
                {
                    this.BeginInvoke(new Action(delegate
                    {
                        _isInstalling = false;
                        _btnInstallAll.Enabled = true;
                        _btnGitPull.Enabled = true;
                        _btnBuildZip.Enabled = true;
                        RefreshEnvironmentChecks();
                    }));
                }
            });
        }

        private void OnBuildZipClicked(object sender, EventArgs e)
        {
            if (_isInstalling) return;
            _btnBuildZip.Enabled = false;
            AppendLog(_txtInstallLog, "Собираю чистый ZIP-архив для передачи...");

            Task.Run(delegate
            {
                try
                {
                    string psScript =
                        "$root = '" + _rootDir.Replace("'", "''") + "'; " +
                        "$stage = Join-Path $env:TEMP ('zalo-tg-realtor-pkg-' + [guid]::NewGuid().ToString('N')); " +
                        "$outZip = Join-Path $root 'zalo-tg-realtor-portable.zip'; " +
                        "if (Test-Path $outZip) { Remove-Item $outZip -Force }; " +
                        "New-Item -ItemType Directory -Path $stage -Force | Out-Null; " +
                        "$exclude = @('node_modules', 'browsers', 'data', '.git', '.env', 'zalo-tg-realtor-portable.zip'); " +
                        "Get-ChildItem -Path $root -Force | Where-Object { $exclude -notcontains $_.Name -and $_.Extension -ne '.zip' } | ForEach-Object { Copy-Item $_.FullName -Destination (Join-Path $stage $_.Name) -Recurse -Force }; " +
                        "Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $outZip -Force; " +
                        "Remove-Item $stage -Recurse -Force; " +
                        "Write-Output ('[OK] Архив готов: ' + $outZip)";

                    int rc = RunStreamingCommand("powershell.exe", "-NoProfile -ExecutionPolicy Bypass -Command \"" + psScript + "\"", _txtInstallLog, false);
                    if (rc == 0)
                    {
                        this.BeginInvoke(new Action(delegate
                        {
                            MessageBox.Show(
                                "Архив создан:\r\n" + Path.Combine(_rootDir, "zalo-tg-realtor-portable.zip"),
                                "Готово",
                                MessageBoxButtons.OK,
                                MessageBoxIcon.Information
                            );
                        }));
                    }
                }
                finally
                {
                    this.BeginInvoke(new Action(delegate { _btnBuildZip.Enabled = true; }));
                }
            });
        }

        private bool CheckLayoutRecursive(Control parent, string tabName)
        {
            if (parent is ComboBox || parent is NumericUpDown)
            {
                return true;
            }

            List<Control> visibleChildren = new List<Control>();
            for (int i = 0; i < parent.Controls.Count; i++)
            {
                Control c = parent.Controls[i];
                if (c.Visible)
                {
                    visibleChildren.Add(c);
                }
            }

            // 1. Check for overlapping visible sibling controls
            for (int i = 0; i < visibleChildren.Count; i++)
            {
                for (int j = i + 1; j < visibleChildren.Count; j++)
                {
                    Control a = visibleChildren[i];
                    Control b = visibleChildren[j];
                    if (a.Bounds.IntersectsWith(b.Bounds))
                    {
                        Console.Error.WriteLine(
                            "LAYOUT OVERLAP [" + tabName + "]: " + a.GetType().Name + "(\"" + a.Text + "\") " + a.Bounds
                            + " intersects " + b.GetType().Name + "(\"" + b.Text + "\") " + b.Bounds
                        );
                        return false;
                    }
                }
            }

            // 2. Check clipping on visible buttons, labels, checkboxes
            for (int i = 0; i < visibleChildren.Count; i++)
            {
                Control c = visibleChildren[i];
                if (c is Button)
                {
                    Size pref = c.PreferredSize;
                    if (c.Width < pref.Width - 2 || c.Height < pref.Height - 2)
                    {
                        Console.Error.WriteLine(
                            "BUTTON CLIPPED [" + tabName + "]: \"" + c.Text + "\" size=" + c.Size + " preferred=" + pref
                        );
                        return false;
                    }
                }
                else if ((c is Label || c is CheckBox) && !string.IsNullOrEmpty(c.Text))
                {
                    Size pref = c.GetPreferredSize(new Size(Math.Max(1, c.Width), 0));
                    if (c.Height < pref.Height - 2)
                    {
                        Console.Error.WriteLine(
                            "TEXT CLIPPED [" + tabName + "]: " + c.GetType().Name + "(\"" + c.Text + "\") size=" + c.Size + " preferred=" + pref
                        );
                        return false;
                    }
                }

                if (!CheckLayoutRecursive(c, tabName))
                {
                    return false;
                }
            }

            return true;
        }

        public bool RunSelfTest()
        {
            string tempEnv = Path.Combine(Path.GetTempPath(), "zalo_gui_selftest_" + Guid.NewGuid().ToString("N") + ".env");
            try
            {
                Dictionary<string, string> updates = new Dictionary<string, string>();
                updates["TELEGRAM_BOT_TOKEN"] = "123456:TESTTOKEN";
                updates["TELEGRAM_FORUM_CHAT_ID"] = "-1001234567890";
                updates["MARKER_EMOJI"] = "🦭";
                EnvStore.SaveUpdates(tempEnv, null, updates);
                Dictionary<string, string> readBack = EnvStore.Read(tempEnv);

                if (EnvStore.Get(readBack, "TELEGRAM_BOT_TOKEN", "") != "123456:TESTTOKEN") return false;
                if (EnvStore.Get(readBack, "TELEGRAM_FORUM_CHAT_ID", "") != "-1001234567890") return false;
                if (EnvStore.Get(readBack, "MARKER_EMOJI", "") != "🦭") return false;
                if (_tabs.TabPages.Count != 3) return false;
                if (_btnToggle == null || _txtLog == null || _trayIcon == null) return false;

                this.StartPosition = FormStartPosition.Manual;
                this.Location = new Point(-30000, -30000);
                this.ShowInTaskbar = false;
                this.Show();

                for (int i = 0; i < _tabs.TabPages.Count; i++)
                {
                    _tabs.SelectedIndex = i;
                    this.PerformLayout();
                    Application.DoEvents();
                    if (!CheckLayoutRecursive(_tabs.TabPages[i], _tabs.TabPages[i].Text.Trim()))
                    {
                        return false;
                    }
                }

                EnableAntiSleep();
                if (_powerRequestHandle == IntPtr.Zero || _powerRequestHandle == new IntPtr(-1) || !_powerExecSet || !_powerSystemSet)
                {
                    Console.Error.WriteLine(
                        "POWER REQUEST FAILED: handle=" + _powerRequestHandle
                        + " exec=" + _powerExecSet
                        + " system=" + _powerSystemSet
                        + " lastErr=" + Marshal.GetLastWin32Error()
                    );
                    return false;
                }
                DisableAntiSleep();

                return true;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("SELF-TEST EXCEPTION: " + ex.Message);
                return false;
            }
            finally
            {
                try { DisableAntiSleep(); } catch { }
                try { this.Hide(); } catch { }
                try { if (File.Exists(tempEnv)) File.Delete(tempEnv); } catch { }
                try
                {
                    if (_trayIcon != null)
                    {
                        _trayIcon.Visible = false;
                        _trayIcon.Dispose();
                    }
                }
                catch { }
            }
        }
    }

    static class Program
    {
        [STAThread]
        static int Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            string exeDir = Path.GetDirectoryName(Application.ExecutablePath);
            string rootDir = exeDir;
            if (!File.Exists(Path.Combine(rootDir, "package.json")))
            {
                DirectoryInfo parent = Directory.GetParent(exeDir);
                if (parent != null && File.Exists(Path.Combine(parent.FullName, "package.json")))
                {
                    rootDir = parent.FullName;
                }
            }

            if (args != null && args.Length > 0 && args[0] == "--self-test")
            {
                using (MainForm form = new MainForm(rootDir))
                {
                    bool ok = form.RunSelfTest();
                    return ok ? 0 : 2;
                }
            }

            bool createdNew;
            using (Mutex mutex = new Mutex(true, "ZaloRealtorGuiSingleInstance", out createdNew))
            {
                if (!createdNew)
                {
                    MessageBox.Show("Программа Zalo → Telegram уже запущена (проверьте трей рядом с часами).", "Zalo → Telegram", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return 0;
                }

                Application.Run(new MainForm(rootDir));
            }
            return 0;
        }
    }
}
