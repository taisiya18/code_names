require('dotenv').config();
const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, { cors: { origin: '*' } });

app.use(express.json());
app.use(express.static('public'));

// ========== БАЗА ДАННЫХ (SQLite) ==========
const dbPath = path.join(__dirname, 'codenames.db');
const db = new sqlite3.Database(dbPath);

db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    games_played INTEGER DEFAULT 0,
    games_won INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS games (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT,
    winner_team TEXT,
    finished_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS game_players (
    game_id INTEGER,
    user_id INTEGER,
    team TEXT,
    FOREIGN KEY(game_id) REFERENCES games(id),
    FOREIGN KEY(user_id) REFERENCES users(id)
  )`);
});

// ========== АУТЕНТИФИКАЦИЯ ==========
app.post('/api/auth/register', async (req, res) => {
  const { username, email, password } = req.body;
  if (!username || username.length < 3 || username.length > 30)
    return res.status(400).json({ error: 'Имя от 3 до 30 символов' });
  if (!email || !email.includes('@') || email.length > 100)
    return res.status(400).json({ error: 'Некорректный email' });
  if (!password || password.length < 6 || !/[A-Z]/.test(password) || !/\d/.test(password))
    return res.status(400).json({ error: 'Пароль: минимум 6 символов, 1 заглавная буква и 1 цифра' });

  try {
    const hash = await bcrypt.hash(password, 10);
    db.run(`INSERT INTO users (username, email, password_hash) VALUES (?, ?, ?)`, [username, email, hash], function(err) {
      if (err) return res.status(400).json({ error: 'Пользователь уже существует' });
      const token = jwt.sign({ id: this.lastID, username }, process.env.JWT_SECRET || 'secret', { expiresIn: '7d' });
      res.json({ token, user: { id: this.lastID, username, email, games_played: 0, games_won: 0 } });
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/auth/login', (req, res) => {
  const { login, password } = req.body;
  db.get(`SELECT * FROM users WHERE username = ? OR email = ?`, [login, login], async (err, user) => {
    if (err || !user) return res.status(401).json({ error: 'Неверные учётные данные' });
    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) return res.status(401).json({ error: 'Неверные учётные данные' });
    const token = jwt.sign({ id: user.id, username: user.username }, process.env.JWT_SECRET || 'secret', { expiresIn: '7d' });
    res.json({ token, user: { id: user.id, username: user.username, email: user.email, games_played: user.games_played, games_won: user.games_won } });
  });
});

app.get('/api/profile/stats', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'No token' });
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'secret');
    db.get(`SELECT games_played, games_won FROM users WHERE id = ?`, [decoded.id], (err, row) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(row || { games_played: 0, games_won: 0 });
    });
  } catch(e) { res.status(401).json({ error: 'Invalid token' }); }
});

// ========== ИГРОВАЯ ЛОГИКА (КОМНАТЫ В ПАМЯТИ) ==========
const rooms = new Map();

function generateRoomId() {
  return Math.random().toString(36).substring(2, 8).toUpperCase();
}

// Словари
const DICTIONARIES = {
  basic: [
    "книга", "солнце", "море", "город", "дом", "кошка", "собака", "окно", "дверь",
    "стол", "стул", "рука", "нога", "голова", "глаз", "нос", "рот", "ухо",
    "вода", "огонь", "земля", "воздух", "время", "день", "ночь", "год", "месяц"
  ],
  advanced: [
    "алгоритм", "библиотека", "компилятор", "дебаггер", "фреймворк", "сервер", "клиент",
    "база данных", "кэш", "маршрутизатор", "контроллер", "микросервис", "контейнер",
    "докер", "кубернетес", "репозиторий", "коммит", "пулреквест", "рефакторинг",
    "юнит тест", "интеграция", "деплой", "мониторинг", "логирование", "авторизация"
  ]
};

function generateBoard(dictName = 'basic') {
  const words = DICTIONARIES[dictName] || DICTIONARIES.basic;
  const shuffled = [...words].sort(() => Math.random() - 0.5).slice(0, 25);
  const colors = [
    "red","red","red","red","red","red","red","red","red",
    "blue","blue","blue","blue","blue","blue","blue","blue",
    "neutral","neutral","neutral","neutral","neutral","neutral","neutral","black"
  ].sort(() => Math.random() - 0.5);
  return shuffled.map((word, i) => ({ word, color: colors[i], revealed: false, index: i }));
}

function countRemaining(room, teamColor) {
  return room.board.filter(card => card.color === teamColor && !card.revealed).length;
}

function checkWin(room) {
  const redRemaining = countRemaining(room, "red");
  const blueRemaining = countRemaining(room, "blue");
  const blackRevealed = room.board.some(card => card.color === "black" && card.revealed);
  if (blackRevealed) return "black";
  if (redRemaining === 0) return "red";
  if (blueRemaining === 0) return "blue";
  return null;
}

// API комнат
app.get('/api/health', (req, res) => res.json({ status: "OK", rooms: rooms.size }));
app.get('/api/create-room', (req, res) => {
  const roomId = generateRoomId();
  const dict = req.query.dict || 'basic';   // можно передать параметр
  const timer = req.query.timer ? parseInt(req.query.timer) : 0;
  rooms.set(roomId, {
    id: roomId,
    players: [],
    board: generateBoard(dict),
    created: Date.now(),
    currentTurn: "red",
    winner: null,
    dictionary: dict,
    timerSeconds: timer,        // 0 – выключен
    currentHint: null,         // { word, number, team }
    hintTimer: null
  });
  res.json({ roomId });
});
app.get('/api/rooms', (req, res) => {
  res.json({ rooms: Array.from(rooms.entries()).map(([id, r]) => ({ id, players: r.players.length })) });
});

// ========== ВСТРОЕННЫЙ HTML (КЛИЕНТ) ==========
function getHtml() {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>Codenames Online</title>
  <script src="/socket.io/socket.io.js"></script>
  <style>
    * { box-sizing: border-box; }
    body { font-family: Arial; background: #f0f2f5; margin: 0; padding: 20px; transition: 0.3s; }
    body.dark { background: #1a1a2e; color: #eee; }
    .container { max-width: 1200px; margin: auto; background: white; border-radius: 20px; padding: 20px; }
    body.dark .container { background: #16213e; }
    .panel { margin: 20px 0; }
    input, select, button { padding: 8px 12px; margin: 5px; border-radius: 8px; border: 1px solid #ccc; }
    button { background: #4299e1; color: white; border: none; cursor: pointer; }
    button:hover { background: #3182ce; }
    .game-board { display: grid; grid-template-columns: repeat(5, 1fr); gap: 10px; margin: 20px 0; }
    .card { aspect-ratio: 1; background: #2d3748; border-radius: 10px; display: flex; align-items: center; justify-content: center; text-align: center; color: white; font-weight: bold; cursor: pointer; padding: 5px; }
    .card.red { background: #e53e3e; }
    .card.blue { background: #3182ce; }
    .card.neutral { background: #a0aec0; }
    .card.black { background: #1a202c; }
    .card.hidden { background: #4a5568; }
    .info { display: flex; flex-wrap: wrap; gap: 15px; justify-content: space-between; background: #e2e8f0; padding: 10px; border-radius: 10px; margin-bottom: 20px; }
    body.dark .info { background: #1f2a48; }
    .chat { border-top: 2px solid #ccc; margin-top: 20px; padding-top: 10px; display: block !important; }
    .chat-messages { height: 200px; min-height: 200px; overflow-y: auto; background: #f9f9f9; border-radius: 8px; padding: 8px; border: 1px solid #ddd; }
    body.dark .chat-messages { background: #0f1428; border-color: #333; }
    .chat-input { display: flex; gap: 8px; margin-top: 8px; }
    .winner { font-size: 1.5rem; font-weight: bold; text-align: center; background: gold; padding: 10px; border-radius: 12px; margin-bottom: 15px; display: none; }
    .error { color: red; }
    .hint-panel { background: #e2e8f0; padding: 10px; border-radius: 8px; margin-top: 10px; display: flex; gap: 10px; align-items: center; }
    body.dark .hint-panel { background: #1f2a48; }
  </style>
</head>
<body>
<div class="container">
  <h1>🎮 Codenames Online</h1>
  <div id="authPanel" class="panel">
    <h3>Вход</h3>
    <input type="text" id="loginLogin" placeholder="Логин или Email">
    <input type="password" id="loginPassword" placeholder="Пароль">
    <button id="loginBtn">Войти</button>
    <button id="showRegBtn">Регистрация</button>
    <div id="authError" class="error"></div>
  </div>
  <div id="regPanel" class="panel" style="display:none;">
    <h3>Регистрация</h3>
    <input type="text" id="regUsername" placeholder="Имя (3-30 символов)">
    <input type="email" id="regEmail" placeholder="Email">
    <input type="password" id="regPassword" placeholder="Пароль (6+, заглавная+цифра)">
    <button id="regBtn">Зарегистрироваться</button>
    <button id="backToLoginBtn">Назад</button>
    <div id="regError" class="error"></div>
  </div>
  <div id="lobbyPanel" style="display:none;">
    <h3>Добро пожаловать, <span id="userName"></span>! <button id="showStatsBtn">📊 Моя статистика</button></h3>
    <div id="statsPanel" style="display:none; background:#f0f0f0; padding:10px; margin:10px 0; border-radius:8px;"></div>
    <button id="createRoomBtn">➕ Создать комнату</button>
    <div style="margin-top:10px;">
      <input type="text" id="roomIdInput" placeholder="ID комнаты">
      <select id="roleSelect">
        <option value="operative">Игрок (operative)</option>
        <option value="spymaster">Ведущий (spymaster)</option>
      </select>
      <button id="joinRoomBtn">Присоединиться</button>
    </div>
    <h4>Активные комнаты</h4>
    <ul id="roomsList"></ul>
  </div>
  <div id="gameArea" style="display:none;">
    <div class="info">
      <span>Комната: <b id="roomIdDisplay"></b></span>
      <span>Игроки: <span id="playersList"></span></span>
      <span>🔴 осталось: <span id="redRemaining">0</span></span>
      <span>🔵 осталось: <span id="blueRemaining">0</span></span>
      <button id="resetBtn">🔄 Новая игра (ведущий)</button>
      <button id="themeToggle">🌓 Тема</button>
      <select id="langSelect"><option value="ru">RU</option><option value="en">EN</option></select>
    </div>
    <div id="winnerMsg" class="winner"></div>
    <div class="game-board" id="gameBoard"></div>
    <div id="hintArea" style="display:none;" class="hint-panel">
      <input type="text" id="hintWord" placeholder="Слово подсказки" maxlength="20">
      <input type="number" id="hintNumber" placeholder="Число" min="1" max="10" value="1">
      <button id="giveHintBtn">Дать подсказку</button>
    </div>
    <div class="chat">
      <div class="chat-messages" id="chatMessages"></div>
      <div class="chat-input">
        <input type="text" id="chatInput" placeholder="Сообщение...">
        <label><input type="checkbox" id="teamCheckbox"> Командный</label>
        <button id="sendChatBtn">Отправить</button>
      </div>
    </div>
  </div>
</div>
<script>
  let socket = null, currentRoomId = null, myRole = null, token = null, currentUser = null;
  const panels = {
    auth: document.getElementById('authPanel'),
    reg: document.getElementById('regPanel'),
    lobby: document.getElementById('lobbyPanel'),
    game: document.getElementById('gameArea')
  };
  async function apiCall(url, data) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  }
  async function fetchStats() {
    const res = await fetch('/api/profile/stats', { headers: { 'Authorization': 'Bearer ' + token } });
    if (res.ok) return await res.json();
    return null;
  }
  document.getElementById('showStatsBtn').onclick = async () => {
    const stats = await fetchStats();
    const panel = document.getElementById('statsPanel');
    if (stats) panel.innerHTML = \`📊 Сыграно игр: \${stats.games_played}, побед: \${stats.games_won}\`;
    else panel.innerHTML = 'Ошибка загрузки статистики';
    panel.style.display = 'block';
    setTimeout(() => panel.style.display = 'none', 5000);
  };
  document.getElementById('showRegBtn').onclick = () => { panels.auth.style.display = 'none'; panels.reg.style.display = 'block'; };
  document.getElementById('backToLoginBtn').onclick = () => { panels.reg.style.display = 'none'; panels.auth.style.display = 'block'; };
  document.getElementById('regBtn').onclick = async () => {
    const username = document.getElementById('regUsername').value.trim();
    const email = document.getElementById('regEmail').value.trim();
    const password = document.getElementById('regPassword').value;
    try {
      const result = await apiCall('/api/auth/register', { username, email, password });
      token = result.token; currentUser = result.user;
      localStorage.setItem('token', token);
      showLobby();
    } catch(e) { document.getElementById('regError').innerText = e.message; }
  };
  document.getElementById('loginBtn').onclick = async () => {
    const login = document.getElementById('loginLogin').value.trim();
    const password = document.getElementById('loginPassword').value;
    try {
      const result = await apiCall('/api/auth/login', { login, password });
      token = result.token; currentUser = result.user;
      localStorage.setItem('token', token);
      showLobby();
    } catch(e) { document.getElementById('authError').innerText = e.message; }
  };
  function showLobby() {
    panels.auth.style.display = 'none'; panels.reg.style.display = 'none';
    panels.lobby.style.display = 'block';
    document.getElementById('userName').innerText = currentUser.username;
    fetchRooms(); setInterval(fetchRooms, 10000);
  }
  async function fetchRooms() {
    const res = await fetch('/api/rooms');
    const data = await res.json();
    const list = document.getElementById('roomsList');
    list.innerHTML = '';
    data.rooms.forEach(r => { const li = document.createElement('li'); li.innerText = r.id + ' (игроков: ' + r.players + ')'; list.appendChild(li); });
  }
  document.getElementById('createRoomBtn').onclick = async () => {
    // Можно добавить выбор словаря и таймера через диалог, для простоты создаём со словарём basic и таймером 30
    const dict = prompt('Словарь (basic/advanced):', 'basic') || 'basic';
    const timer = prompt('Таймер хода (сек, 0 - выкл):', '30') || '0';
    const res = await fetch(\`/api/create-room?dict=\${dict}&timer=\${timer}\`);
    const data = await res.json();
    document.getElementById('roomIdInput').value = data.roomId;
    joinRoom(data.roomId);
  };
  document.getElementById('joinRoomBtn').onclick = () => joinRoom(document.getElementById('roomIdInput').value.trim());
  function joinRoom(roomId) {
    if (!roomId) return;
    const playerName = currentUser.username;
    const role = document.getElementById('roleSelect').value;
    if (socket) socket.disconnect();
    socket = io();
    socket.on('connect', () => socket.emit('join-room', { roomId, playerName, role }));
    currentRoomId = roomId; myRole = role;
    panels.lobby.style.display = 'none'; panels.game.style.display = 'block';
    document.getElementById('roomIdDisplay').innerText = roomId;
    // Показать панель подсказки только ведущему
    if (role === 'spymaster') document.getElementById('hintArea').style.display = 'flex';
    else document.getElementById('hintArea').style.display = 'none';
    socket.on('room-state', (data) => { renderBoard(data.board); updateRemaining(data.remaining); if (data.winner) showWinner(data.winner); updatePlayers(data.players); });
    socket.on('board-update', (data) => { renderBoard(data.board); updateRemaining(data.remaining); });
    socket.on('players-update', updatePlayers);
    socket.on('game-over', ({ winner }) => showWinner(winner));
    socket.on('chat-message', (data) => { const div = document.createElement('div'); div.innerText = data.username + ': ' + data.message; document.getElementById('chatMessages').appendChild(div); document.getElementById('chatMessages').scrollTop = document.getElementById('chatMessages').scrollHeight; });
    socket.on('new-hint', ({ word, number }) => { alert(\`Подсказка: \${word} — \${number}\`); });
    socket.on('error', alert);
  }
  function updateRemaining(rem) { document.getElementById('redRemaining').innerText = rem.red; document.getElementById('blueRemaining').innerText = rem.blue; }
  function updatePlayers(players) { document.getElementById('playersList').innerHTML = players.map(p => p.name + (p.role==='spymaster'?' (ведущий)':'')).join(', '); }
  function renderBoard(board) {
    const container = document.getElementById('gameBoard'); container.innerHTML = '';
    board.forEach(card => {
      const div = document.createElement('div');
      div.className = 'card ' + card.color;
      div.innerText = card.word;
      if (!card.revealed && myRole === 'operative') { div.style.cursor = 'pointer'; div.onclick = () => socket.emit('reveal-card', { roomId: currentRoomId, cardIndex: card.index }); }
      container.appendChild(div);
    });
  }
  function showWinner(winner) {
    const msgDiv = document.getElementById('winnerMsg');
    if (winner === 'red') msgDiv.innerText = '🔴 Победа красных!';
    else if (winner === 'blue') msgDiv.innerText = '🔵 Победа синих!';
    else if (winner === 'black') msgDiv.innerText = '💀 Чёрная карточка!';
    msgDiv.style.display = 'block';
    setTimeout(() => msgDiv.style.display = 'none', 5000);
  }
  document.getElementById('resetBtn').onclick = () => { if (confirm('Новая игра?')) socket.emit('reset-game', { roomId: currentRoomId }); };
  document.getElementById('giveHintBtn').onclick = () => {
    const word = document.getElementById('hintWord').value.trim();
    const number = parseInt(document.getElementById('hintNumber').value);
    if (!word || !number) return alert('Введите слово и число');
    socket.emit('give-hint', { roomId: currentRoomId, word, number });
    document.getElementById('hintWord').value = '';
    document.getElementById('hintNumber').value = '1';
  };
  document.getElementById('sendChatBtn').onclick = () => {
    const msg = document.getElementById('chatInput').value.trim();
    if (!msg) return;
    const isTeam = document.getElementById('teamCheckbox').checked;
    socket.emit('chat-message', { roomId: currentRoomId, message: msg, isTeam });
    document.getElementById('chatInput').value = '';
  };
  if (localStorage.getItem('theme') === 'dark') document.body.classList.add('dark');
  document.getElementById('themeToggle').onclick = () => { document.body.classList.toggle('dark'); localStorage.setItem('theme', document.body.classList.contains('dark') ? 'dark' : 'light'); };
  localStorage.removeItem('token');
</script>
</body>
</html>`;
}

app.get('/', (req, res) => res.send(getHtml()));

// ========== ОБРАБОТЧИКИ SOCKET.IO ==========
io.on("connection", (socket) => {
  console.log("⚡ Новый клиент:", socket.id);

  socket.on("join-room", ({ roomId, playerName, role }) => {
    const room = rooms.get(roomId);
    if (!room) { socket.emit("error", "Комната не найдена"); return; }
    const player = { socketId: socket.id, name: playerName || "Аноним", role, team: null };
    room.players.push(player);
    socket.join(roomId);
    socket.data.roomId = roomId;
    const boardForPlayer = room.board.map(card => ({
      word: card.word,
      color: (role === "spymaster" || card.revealed) ? card.color : "hidden",
      revealed: card.revealed,
      index: card.index
    }));
    socket.emit("room-state", {
      roomId,
      board: boardForPlayer,
      players: room.players.map(p => ({ name: p.name, role: p.role })),
      currentTurn: room.currentTurn,
      winner: room.winner,
      remaining: { red: countRemaining(room, "red"), blue: countRemaining(room, "blue") }
    });
    io.to(roomId).emit("players-update", room.players.map(p => ({ name: p.name, role: p.role })));
  });

  socket.on("give-hint", ({ roomId, word, number }) => {
    const room = rooms.get(roomId);
    if (!room || room.winner) return;
    const player = room.players.find(p => p.socketId === socket.id);
    if (!player || player.role !== "spymaster") return;
    // Простая проверка: слово не должно быть среди слов на поле (защита от омонимов)
    if (room.board.some(card => card.word === word)) {
      socket.emit("error", "Запрещённая подсказка (слово есть на поле)");
      return;
    }
    room.currentHint = { word, number, team: player.team || "red", remaining: number };
    // Рассылаем подсказку всем (обычные игроки видят слово и число)
    io.to(roomId).emit("new-hint", { word, number });
    // Запуск таймера хода, если включён
    if (room.timerSeconds > 0 && room.currentTimer) clearTimeout(room.currentTimer);
    if (room.timerSeconds > 0) {
      room.currentTimer = setTimeout(() => {
        // Переход хода по истечении таймера
        io.to(roomId).emit("error", "Время хода истекло! Ход переходит другой команде.");
        room.currentHint = null;
        room.currentTurn = room.currentTurn === "red" ? "blue" : "red";
        // Оповещаем о смене хода
        io.to(roomId).emit("turn-change", { turn: room.currentTurn });
      }, room.timerSeconds * 1000);
    }
  });

  socket.on("reveal-card", ({ roomId, cardIndex }) => {
    const room = rooms.get(roomId);
    if (!room || room.winner) return;
    const card = room.board[cardIndex];
    if (!card || card.revealed) return;
    const player = room.players.find(p => p.socketId === socket.id);
    if (!player || player.role !== "operative") return;

    card.revealed = true;
    const winner = checkWin(room);
    if (winner) {
      if (room.currentTimer) clearTimeout(room.currentTimer);
      room.winner = winner;
      io.to(roomId).emit("game-over", { winner });
      // Обновление статистики в БД (упрощённо: увеличиваем games_played и games_won победившей команде)
      // Найдём игроков победившей команды (пока команды не распределены, обновим всем, но лучше потом добавить распределение)
      // Для простоты пропустим, но можно добавить позже.
    } else {
      // Проверка, к какой команде относится открытая карточка
      if (card.color === "black") {
        // Чёрная - конец игры
        if (room.currentTimer) clearTimeout(room.currentTimer);
        io.to(roomId).emit("game-over", { winner: "black" });
        room.winner = "black";
      } else if (card.color === "red" || card.color === "blue") {
        // Если открыта своя карточка и есть активная подсказка, уменьшаем счётчик
        if (room.currentHint && room.currentHint.remaining > 0 && room.currentHint.team === card.color) {
          room.currentHint.remaining--;
          // Если счётчик дошёл до 0 – ход переходит к другой команде
          if (room.currentHint.remaining === 0) {
            room.currentHint = null;
            if (room.currentTimer) clearTimeout(room.currentTimer);
            room.currentTurn = room.currentTurn === "red" ? "blue" : "red";
            io.to(roomId).emit("turn-change", { turn: room.currentTurn });
          } else {
            // продолжение хода, сброс таймера
            if (room.currentTimer) clearTimeout(room.currentTimer);
            if (room.timerSeconds > 0) {
              room.currentTimer = setTimeout(() => {
                io.to(roomId).emit("error", "Время хода истекло!");
                room.currentHint = null;
                room.currentTurn = room.currentTurn === "red" ? "blue" : "red";
                io.to(roomId).emit("turn-change", { turn: room.currentTurn });
              }, room.timerSeconds * 1000);
            }
          }
        } else {
          // Открыта чужая или нейтральная – переход хода
          room.currentHint = null;
          if (room.currentTimer) clearTimeout(room.currentTimer);
          room.currentTurn = room.currentTurn === "red" ? "blue" : "red";
          io.to(roomId).emit("turn-change", { turn: room.currentTurn });
        }
      } else {
        // Нейтральная – переход хода
        room.currentHint = null;
        if (room.currentTimer) clearTimeout(room.currentTimer);
        room.currentTurn = room.currentTurn === "red" ? "blue" : "red";
        io.to(roomId).emit("turn-change", { turn: room.currentTurn });
      }
    }

    // Рассылаем обновлённую доску
    for (let p of room.players) {
      const boardForPlayer = room.board.map(c => ({
        word: c.word,
        color: (p.role === "spymaster" || c.revealed) ? c.color : "hidden",
        revealed: c.revealed,
        index: c.index
      }));
      io.to(p.socketId).emit("board-update", {
        board: boardForPlayer,
        remaining: { red: countRemaining(room, "red"), blue: countRemaining(room, "blue") }
      });
    }
  });

  socket.on("reset-game", ({ roomId }) => {
    const room = rooms.get(roomId);
    if (room && room.players.some(p => p.socketId === socket.id && p.role === "spymaster")) {
      if (room.currentTimer) clearTimeout(room.currentTimer);
      room.board = generateBoard(room.dictionary);
      room.winner = null;
      room.currentTurn = "red";
      room.currentHint = null;
      for (let p of room.players) {
        const boardForPlayer = room.board.map(c => ({
          word: c.word,
          color: (p.role === "spymaster" || c.revealed) ? c.color : "hidden",
          revealed: false,
          index: c.index
        }));
        io.to(p.socketId).emit("room-state", {
          roomId,
          board: boardForPlayer,
          players: room.players.map(p => ({ name: p.name, role: p.role })),
          currentTurn: "red",
          winner: null,
          remaining: { red: 9, blue: 8 }
        });
      }
    }
  });

  socket.on("chat-message", ({ roomId, message, isTeam }) => {
    const room = rooms.get(roomId);
    if (!room) return;
    const player = room.players.find(p => p.socketId === socket.id);
    if (!player) return;
    const targets = room.players.map(p => p.socketId);
    targets.forEach(sid => io.to(sid).emit("chat-message", { username: player.name, message, isTeam, timestamp: Date.now() }));
  });

  socket.on("disconnect", () => {
    console.log("❌ Отключился:", socket.id);
    const roomId = socket.data.roomId;
    if (roomId && rooms.has(roomId)) {
      const room = rooms.get(roomId);
      room.players = room.players.filter(p => p.socketId !== socket.id);
      io.to(roomId).emit("players-update", room.players.map(p => ({ name: p.name, role: p.role })));
      if (room.players.length === 0) {
        if (room.currentTimer) clearTimeout(room.currentTimer);
        rooms.delete(roomId);
        console.log(`🗑️ Комната ${roomId} удалена`);
      }
    }
  });
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`🚀 Сервер запущен на http://localhost:${PORT}`);
  console.log("📊 SQLite база данных подключена");
});