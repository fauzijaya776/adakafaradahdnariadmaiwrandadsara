'use strict';

module.exports = function createMenuMedia(imagePath) {
    let asset = {};

    async function send(ctx, message, keyboard) {
        const current = asset;
        const options = { parse_mode: 'Markdown', reply_markup: keyboard.reply_markup };
        if (message.length <= 1024) {
            try {
                const sent = await ctx.replyWithPhoto(current.id || { source: imagePath }, { ...options, caption: message });
                current.id = sent?.photo?.at(-1)?.file_id || current.id;
                return;
            } catch (error) {
                if (error.response?.error_code === 400) delete current.id;
            }
        }
        try {
            await ctx.reply(message, options);
        } catch (error) {
            if (!/parse entities/i.test(error.description || error.message || '')) throw error;
            await ctx.reply(message, { reply_markup: keyboard.reply_markup });
        }
    }

    async function replace(ctx, message, keyboard) {
        if (ctx.callbackQuery.message?.photo && message.length <= 1024) {
            try {
                await ctx.editMessageCaption(message, { parse_mode: 'Markdown', reply_markup: keyboard.reply_markup });
                return;
            } catch (error) {
                if (/message is not modified/i.test(error.description || error.message || '')) return;
            }
        }
        await send(ctx, message, keyboard);
        await ctx.deleteMessage().catch(() => {});
    }

    return { send, replace, invalidate() { asset = {}; } };
};
