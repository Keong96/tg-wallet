-- 启用密码学扩展
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 用户表
CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    telegram_id VARCHAR(100) UNIQUE NOT NULL,
    username VARCHAR(100),
    balance NUMERIC(20, 6) DEFAULT 0.000000, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- 管理员表
CREATE TABLE IF NOT EXISTS admins (
    id SERIAL PRIMARY KEY,
    username VARCHAR(50) UNIQUE NOT NULL,
    password_hash TEXT NOT NULL
);

-- 交易记录表
CREATE TABLE IF NOT EXISTS transactions (
    id SERIAL PRIMARY KEY,
    user_id INT REFERENCES users(id) ON DELETE CASCADE,
    type VARCHAR(20) NOT NULL,
    amount NUMERIC(20, 6) NOT NULL,
    game_name VARCHAR(100),
    status VARCHAR(20) DEFAULT 'completed', -- 'completed', 'pending', 'failed', 'cancelled'
    transaction_id VARCHAR(100) UNIQUE,     -- 游戏商提供的账单订单号，全局唯一
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- 创建默认管理员
INSERT INTO admins (username, password_hash)
VALUES ('admin', crypt('qwer1234', gen_salt('bf')))
ON CONFLICT (username) DO NOTHING;