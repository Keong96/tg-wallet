const express = require('express');
const { Pool } = require('pg');
const session = require('express-session');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// 配置 Session
app.use(session({
    secret: process.env.SESSION_SECRET || 'tg_wallet_secure_key_123',
    resave: false,
    saveUninitialized: true,
    cookie: { maxAge: 24 * 60 * 60 * 1000 }
}));

let gamesList = [];

// 数据库连接池
const pool = new Pool({
    host: process.env.DB_HOST || 'localhost',
    user: process.env.DB_USER || 'postgres',
    database: process.env.DB_NAME || 'tg_wallet_db',
    port: process.env.DB_PORT || 5432,
});

function connectDbWithRetry() {
    pool.query('SELECT NOW()', (err, res) => {
        if (err) {
            console.error('Database connection failed, retrying in 3 seconds...', err);
            setTimeout(connectDbWithRetry, 3000);
        } else {
            console.log('Database connected successfully');
        }
    });
}
connectDbWithRetry();

// =================== 游戏商 API 配置 ===================
const RGS_SECRET = process.env.RGS_SECRET || 'dQdNtXP5ZuKHWYub2Q9mnMcxJ7338qap'; // 游戏密钥
const RGS_API_KEY = process.env.RGS_API_KEY || 'op'; // 运营商标识 (operator)
const RGS_BASE_URL = process.env.RGS_BASE_URL || 'https://api.prerelease-env.biz'; // 游戏API网关

// =================== 签名工具函数 ===================
/**
 * 按照规范生成 HMAC_SHA256 签名，并转换成 Base64URL 格式
 */
function generateSignature(body, secret, timestamp) {
    const sortedKeys = Object.keys(body).sort();
    const sortedPairs = sortedKeys.map(key => {
        const val = body[key];
        return `${key}=${val === null || val === undefined ? '' : val}`;
    });
    const queryString = sortedPairs.join('&');
    const dataToSign = `${queryString}:${secret}${timestamp}`;

    const hmac = crypto.createHmac('sha256', secret);
    hmac.update(dataToSign);
    const hash = hmac.digest();

    return hash.toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=/g, '');
}

/**
 * 验证传入的请求签名是否真实有效
 */
function verifyIncomingSignature(req, secret) {
    const signatureHeader = req.headers['signature'] || '';
    const timestamp = req.headers['timestamp'];
    if (!signatureHeader || !timestamp) return false;

    const parts = signatureHeader.split(':');
    if (parts.length !== 2) return false;
    const incomingSign = parts[1];

    const computedSign = generateSignature(req.body, secret, timestamp);
    return computedSign === incomingSign;
}

async function fetchGameListOnStartup() {
    const username = process.env.OPS_USERNAME;
    const password = process.env.OPS_PASSWORD;

    if (!username || !password) {
        console.log("【提示】未在 docker-compose.yml 中配置 OPS_USERNAME 或 OPS_PASSWORD，跳过大厅游戏同步。");
        return;
    }

    try {
        console.log("【OPS大厅】正在后台尝试登录以同步大厅列表...");
        const params = new URLSearchParams();
        params.append('username', username);
        params.append('password', password);

        // 1. 登录获取令牌
        const loginRes = await axios.post('https://opscore-ky.ob.games/auth/login/', params, {
            headers: {
                'Accept': 'application/json',
                'Content-Type': 'application/x-www-form-urlencoded'
            }
        });

        const accessToken = loginRes.data.access;
        console.log("【OPS大厅】登录成功！已获取 JWT 安全凭证。");

        // 2. 拉取游戏列表并存入内存
        console.log("【OPS大厅】正在拉取游戏厂商完整大厅列表...");
        const gamesRes = await axios.get('https://opscore-ky.ob.games/games/games/v1/?no_pagination=true', {
            headers: {
                'Accept': 'application/json',
                'Authorization': `Bearer ${accessToken}`
            }
        });

        // 将获取到的真实数据直接赋值给全局变量
        gamesList = gamesRes.data;
        console.log(`【OPS大厅】同步成功！共实时载入 ${gamesList.length} 个官方合作游戏。`);
    } catch (err) {
        console.error("【OPS大厅】自动同步大厅列表失败:", err.response ? err.response.data : err.message);
    }
}

// =================== TG 会话静默注册中间件 ===================
app.use(async (req, res, next) => {
    const { tgId, username } = req.query;
    if (tgId) {
        try {
            let result = await pool.query('SELECT * FROM users WHERE telegram_id = $1', [tgId]);
            let user;
            if (result.rows.length === 0) {
                const newUser = await pool.query(
                    'INSERT INTO users (telegram_id, username) VALUES ($1, $2) RETURNING *',
                    [tgId, username || `TG_User_${tgId}`]
                );
                user = newUser.rows[0];
            } else {
                user = result.rows[0];
                if (username && user.username !== username) {
                    await pool.query('UPDATE users SET username = $1 WHERE telegram_id = $2', [username, tgId]);
                    user.username = username;
                }
            }
            req.session.userId = user.id;
            req.session.tgId = user.telegram_id;
        } catch (err) {
            console.error("User validation error:", err);
        }
    }
    next();
});

// 权限验证中间件
function requireUser(req, res, next) {
    if (!req.session.userId) {
        return res.status(401).send('<h3>请从 Telegram 机器人入口重新访问本页面</h3>');
    }
    next();
}

function requireAdmin(req, res, next) {
    if (!req.session.adminId) {
        return res.redirect('/admin/login');
    }
    next();
}

// =================== 用户操作逻辑 ===================

// 大厅入口
app.get('/', requireUser, async (req, res) => {
    try {
        const userRes = await pool.query('SELECT * FROM users WHERE id = $1', [req.session.userId]);
        const txRes = await pool.query(
            'SELECT * FROM transactions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20',
            [req.session.userId]
        );

        res.render('wallet', { 
            user: userRes.rows[0], 
            transactions: txRes.rows,
            games: gamesList // 直接将内存中的官方游戏列表传给 wallet.ejs
        });
    } catch (err) {
        console.error("大厅页面加载异常:", err);
        res.status(500).send("Internal Server Error");
    }
});

// 充值接口
app.post('/api/deposit', requireUser, async (req, res) => {
    const amount = parseFloat(req.body.amount);
    if (isNaN(amount) || amount <= 0) return res.status(400).send("Invalid amount");

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query('UPDATE users SET balance = balance + $1 WHERE id = $2', [amount, req.session.userId]);
        await client.query(
            'INSERT INTO transactions (user_id, type, amount, status) VALUES ($1, $2, $3, $4)',
            [req.session.userId, 'deposit', amount, 'completed']
        );
        await client.query('COMMIT');
        res.redirect('/');
    } catch (e) {
        await client.query('ROLLBACK');
        res.status(500).send("Transaction Failed");
    } finally {
        client.release();
    }
});

// 提现接口
app.post('/api/withdraw', requireUser, async (req, res) => {
    const amount = parseFloat(req.body.amount);
    if (isNaN(amount) || amount <= 0) return res.status(400).send("Invalid amount");

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const userRes = await client.query('SELECT balance FROM users WHERE id = $1 FOR UPDATE', [req.session.userId]);
        const currentBalance = parseFloat(userRes.rows[0].balance);

        if (currentBalance < amount) {
            await client.query('ROLLBACK');
            return res.status(400).send("余额不足");
        }

        await client.query('UPDATE users SET balance = balance - $1 WHERE id = $2', [amount, req.session.userId]);
        await client.query(
            'INSERT INTO transactions (user_id, type, amount, status) VALUES ($1, $2, $3, $4)',
            [req.session.userId, 'withdraw', amount, 'completed']
        );
        await client.query('COMMIT');
        res.redirect('/');
    } catch (e) {
        await client.query('ROLLBACK');
        res.status(500).send("Transaction Failed");
    } finally {
        client.release();
    }
});

// =================== 获取真实游戏链接 ===================
app.get('/game/:code', requireUser, async (req, res) => {
    const gameCode = req.params.code;
    const userId = req.session.userId;

    try {
        const userRes = await pool.query('SELECT * FROM users WHERE id = $1', [userId]);
        const user = userRes.rows[0];

        const timestamp = Math.floor(Date.now() / 1000);

        // 构造游戏链接请求参数
        const requestBody = {
            game: gameCode,
            player: user.telegram_id,
            player_name: user.username,
            currency: 'USDT',
            lang: 'zh-CN',
            device: 'mobile',
            lobby: `${process.env.APP_DOMAIN || 'http://85.192.24.119:3009'}/`,
            fun: false
        };

        const sign = generateSignature(requestBody, RGS_SECRET, timestamp);
        const headers = {
            'Content-Type': 'application/json; charset=utf-8',
            'Signature': `${RGS_API_KEY}:${sign}`,
            'Timestamp': timestamp
        };

        const rgsResponse = await axios.post(`${RGS_BASE_URL}/seamless/game_url`, requestBody, { headers });

        if (rgsResponse.status === 200) {
            res.redirect(rgsResponse.data); // 重定向进入第三方游戏
        } else {
            res.status(500).send("获取游戏服务器地址失败");
        }
    } catch (err) {
        console.error("启动游戏错误:", err.response ? err.response.data : err.message);
        res.status(500).send("游戏大厅正在维护，请稍后再试");
    }
});

// =================== SEAMLESS (单一钱包) 游戏商调用回调 ===================

// 1. 查询余额回调
app.put('/seamless/balance', async (req, res) => {
    if (!verifyIncomingSignature(req, RGS_SECRET)) {
        return res.status(400).json({ message: "INVALID_SIGNATURE", description: "Invalid sign" });
    }

    const { player } = req.body;
    try {
        const userRes = await pool.query('SELECT balance FROM users WHERE telegram_id = $1', [player]);
        if (userRes.rows.length === 0) {
            return res.status(400).json({ message: "INVALID_ACCOUNT" });
        }
        res.status(200).json({
            balance: parseFloat(userRes.rows[0].balance).toFixed(2),
            timestamp: Date.now()
        });
    } catch (err) {
        res.status(500).json({ message: "FAILURE", description: err.message });
    }
});

// 2. 下注扣款回调
app.put('/seamless/bet', async (req, res) => {
    if (!verifyIncomingSignature(req, RGS_SECRET)) {
        return res.status(400).json({ message: "INVALID_SIGNATURE" });
    }

    const { transaction_id, game, player, amount } = req.body;
    const betAmount = parseFloat(amount);

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const userRes = await client.query('SELECT id, balance FROM users WHERE telegram_id = $1 FOR UPDATE', [player]);
        if (userRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: "INVALID_ACCOUNT" });
        }

        const user = userRes.rows[0];
        const currentBalance = parseFloat(user.balance);

        if (currentBalance < betAmount) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: "BALANCE_INSUFFICIENT" });
        }

        // 幂等校验：防止由于重复投单造成二次扣款
        const txCheck = await client.query('SELECT id FROM transactions WHERE transaction_id = $1', [transaction_id]);
        if (txCheck.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: "DUPLICATE_OPERATION" });
        }

        const newBalance = currentBalance - betAmount;
        await client.query('UPDATE users SET balance = $1 WHERE id = $2', [newBalance, user.id]);
        await client.query(
            'INSERT INTO transactions (user_id, type, amount, game_name, status, transaction_id) VALUES ($1, $2, $3, $4, $5, $6)',
            [user.id, 'game_in', betAmount, game, 'completed', transaction_id]
        );

        await client.query('COMMIT');
        res.status(200).json({
            balance: newBalance.toFixed(2),
            timestamp: Date.now()
        });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ message: "FAILURE" });
    } finally {
        client.release();
    }
});

// 3. 结算赢钱回调
app.put('/seamless/win', async (req, res) => {
    if (!verifyIncomingSignature(req, RGS_SECRET)) {
        return res.status(400).json({ message: "INVALID_SIGNATURE" });
    }

    const { transaction_id, game, player, amount } = req.body;
    const winAmount = parseFloat(amount);

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const userRes = await client.query('SELECT id, balance FROM users WHERE telegram_id = $1 FOR UPDATE', [player]);
        if (userRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: "INVALID_ACCOUNT" });
        }

        const user = userRes.rows[0];

        // 幂等校验
        const txCheck = await client.query('SELECT id FROM transactions WHERE transaction_id = $1', [transaction_id]);
        if (txCheck.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: "DUPLICATE_OPERATION" });
        }

        const newBalance = parseFloat(user.balance) + winAmount;
        await client.query('UPDATE users SET balance = $1 WHERE id = $2', [newBalance, user.id]);
        await client.query(
            'INSERT INTO transactions (user_id, type, amount, game_name, status, transaction_id) VALUES ($1, $2, $3, $4, $5, $6)',
            [user.id, 'game_out', winAmount, game, 'completed', transaction_id]
        );

        await client.query('COMMIT');
        res.status(200).json({
            balance: newBalance.toFixed(2),
            status: "settled",
            timestamp: Date.now()
        });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ message: "FAILURE" });
    } finally {
        client.release();
    }
});

// 4. 游戏商退款回调 (分局无效/撤单情况)
app.put('/seamless/refund', async (req, res) => {
    if (!verifyIncomingSignature(req, RGS_SECRET)) {
        return res.status(400).json({ message: "INVALID_SIGNATURE" });
    }

    const { transaction_id, game, player, amount } = req.body;
    const refundAmount = parseFloat(amount);

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const userRes = await client.query('SELECT id, balance FROM users WHERE telegram_id = $1 FOR UPDATE', [player]);
        if (userRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: "INVALID_ACCOUNT" });
        }

        const user = userRes.rows[0];

        // 幂等校验
        const txCheck = await client.query('SELECT id FROM transactions WHERE transaction_id = $1', [transaction_id]);
        if (txCheck.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: "DUPLICATE_OPERATION" });
        }

        const newBalance = parseFloat(user.balance) + refundAmount;
        await client.query('UPDATE users SET balance = $1 WHERE id = $2', [newBalance, user.id]);
        await client.query(
            'INSERT INTO transactions (user_id, type, amount, game_name, status, transaction_id) VALUES ($1, $2, $3, $4, $5, $6)',
            [user.id, 'game_out', refundAmount, game, 'cancelled', transaction_id] // 退款写为已取消订单
        );

        await client.query('COMMIT');
        res.status(200).json({
            balance: newBalance.toFixed(2),
            status: "cancelled",
            timestamp: Date.now()
        });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ message: "FAILURE" });
    } finally {
        client.release();
    }
});

// 5. 局状态验证回调 (订单状态验证)
app.put('/seamless/round_status', async (req, res) => {
    if (!verifyIncomingSignature(req, RGS_SECRET)) {
        return res.status(400).json({ message: "INVALID_SIGNATURE" });
    }

    const { round } = req.body;
    try {
        // 根据游戏商发来的局号(round)，寻找对应账单记录
        const txRes = await pool.query('SELECT type, status FROM transactions WHERE transaction_id LIKE $1', [`%${round}%`]);
        
        let status = 'running'; // 默认处理中
        if (txRes.rows.length > 0) {
            const tx = txRes.rows[0];
            if (tx.status === 'cancelled') {
                status = 'cancelled';
            } else if (tx.type === 'game_out') {
                status = 'settled';
            }
        }
        res.status(200).json({
            status: status,
            timestamp: Date.now()
        });
    } catch (err) {
        res.status(500).json({ message: "FAILURE" });
    }
});

// 6. 登出通知回调
app.put('/seamless/logout', async (req, res) => {
    // 游戏商异步注销用户，直接返回成功响应
    res.status(200).json({ timestamp: Date.now() });
});


// =================== 管理员后台业务 ===================

// 管理后台登录页
app.get('/admin/login', (req, res) => {
    res.render('admin/login', { error: null });
});

// 管理后台登录验证 (pgcrypto)
app.post('/admin/login', async (req, res) => {
    const { username, password } = req.body;
    try {
        const result = await pool.query(
            "SELECT id, username FROM admins WHERE username = $1 AND password_hash = crypt($2, password_hash)",
            [username, password]
        );
        if (result.rows.length > 0) {
            req.session.adminId = result.rows[0].id;
            res.redirect('/admin/dashboard');
        } else {
            res.render('admin/login', { error: '账号或密码不正确' });
        }
    } catch (err) {
        res.render('admin/login', { error: '数据库认证异常' });
    }
});

// 管理后台面板
app.get('/admin/dashboard', requireAdmin, async (req, res) => {
    try {
        const usersRes = await pool.query('SELECT * FROM users ORDER BY id DESC');
        const txsRes = await pool.query(
            'SELECT t.*, u.username as user_name FROM transactions t JOIN users u ON t.user_id = u.id ORDER BY t.created_at DESC LIMIT 50'
        );
        res.render('admin/dashboard', { users: usersRes.rows, transactions: txsRes.rows });
    } catch (err) {
        res.status(500).send("Admin dashboard load error");
    }
});

// 管理员修改用户资料
app.post('/admin/users/edit', requireAdmin, async (req, res) => {
    const { userId, username, balance } = req.body;
    try {
        await pool.query(
            'UPDATE users SET username = $1, balance = $2 WHERE id = $3',
            [username, parseFloat(balance), parseInt(userId)]
        );
        res.redirect('/admin/dashboard');
    } catch (err) {
        res.status(500).send("修改用户资料失败");
    }
});

// 管理员登出
app.get('/admin/logout', (req, res) => {
    req.session.destroy();
    res.redirect('/admin/login');
});

// 监听端口
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Web Server is running on port ${PORT}`);

    fetchGameListOnStartup(); 
});