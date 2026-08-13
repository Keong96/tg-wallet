const TelegramBot = require('node-telegram-bot-api');
const fs = require('fs');
const path = require('path');

const token = process.env.BOT_TOKEN;
const domain = process.env.APP_DOMAIN || 'http://185.230.143.41:3009';

if (!token) {
    console.error("运行错误: 环境变量 BOT_TOKEN 未配置！请在 docker-compose.yml 中进行设置。");
    process.exit(1);
}

const bot = new TelegramBot(token, { polling: true });
console.log("【星空娱乐机器人】(bot.js) 启动成功，正在监听用户指令...");

bot.onText(/\/start/, (msg) => {
    const chatId = msg.chat.id;
    const tgId = msg.from.id;
    const rawUsername = msg.from.username || msg.from.first_name || `User_${tgId}`;
    const username = encodeURIComponent(rawUsername);

    const webappUrl = `${domain}/?tgId=${tgId}&username=${username}`;

    // 欢迎词文案（由于发送图片时，文字将作为图片的 Caption，字数限制为 1024 字符，此文案完全适用）
    const welcomeMessage = 
        `🔥欢迎光临星空娱乐游戏平台🔥\n\n` +
        `✅ 免注册 、免实名\n` +
        `✅ 支持USDT筹码\n` +
        `✅ 提供USDT、法币等充值方式\n` +
        `✅ 2亿现金储备，100%包出款\n\n` +
        `🎰PG.PP电子,🐠捕鱼,🎴棋牌，⚽️体育，👩🏻‍💼真人，应有尽有\n\n` +
        `🔗 点击下方按钮打开链接`;

    const opts = {
        reply_markup: {
            inline_keyboard: [
                [
                    {
                        text: '🎮 进入星空娱乐游戏大厅',
                        url: webappUrl
                    }
                ]
            ]
        }
    };

    // 本地图片的绝对路径
    const photoPath = path.join(__dirname, 'public', 'images', 'bot_welcome_image.jpg');

    // 检测本地图片是否存在
    if (fs.existsSync(photoPath)) {
        // 使用 sendPhoto 发送，文案置于图片下方 (caption)
        bot.sendPhoto(chatId, photoPath, {
            caption: welcomeMessage,
            reply_markup: opts.reply_markup
        })
        .then(() => {
            console.log(`[发送成功] 已成功向用户发送图片欢迎卡片： ${rawUsername} (${tgId})`);
        })
        .catch((err) => {
            console.error("[发送失败 - 带有图片]", err);
        });
    } else {
        // 若找不到图片，自动降级为文字发送，保证业务不中断
        console.warn(`[未找到欢迎图片] 路径不存在: ${photoPath}，已自动降级为文字菜单发送。`);
        bot.sendMessage(chatId, welcomeMessage, opts)
            .then(() => {
                console.log(`[发送成功] 已成功向用户发送文字菜单： ${rawUsername} (${tgId})`);
            })
            .catch((err) => {
                console.error("[发送失败 - 纯文字]", err);
            });
    }
});