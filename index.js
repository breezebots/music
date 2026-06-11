const { Client, GatewayIntentBits } = require('discord.js');
const {
  joinVoiceChannel, createAudioPlayer, createAudioResource,
  AudioPlayerStatus, VoiceConnectionStatus, StreamType
} = require('@discordjs/voice');
const playdl = require('play-dl');
require('dotenv').config();

// ============================================================
//  🎭 COLUMBINA — Discord Music Bot
// ============================================================

const BOT_NAME = 'Columbina';
const PREFIX   = '!';
const OWNER_ID = process.env.OWNER_ID;

const noPrefixUsers = new Map();
const queues        = new Map();

// ── Auth play-dl with YouTube cookie if provided ─────────────
async function initPlayDL() {
  try {
    if (process.env.YT_COOKIE) {
      await playdl.setToken({ youtube: { cookie: process.env.YT_COOKIE } });
      console.log('🍪 YouTube cookie set.');
    }
    // Refresh soundcloud token (free, no auth needed)
    if (playdl.is_expired()) await playdl.refreshToken();
  } catch (e) {
    console.warn('⚠️ play-dl token init warning:', e.message);
  }
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
  ],
});

client.once('ready', async () => {
  await initPlayDL();
  console.log(`✅ ${BOT_NAME} is online as ${client.user.tag}`);
  client.user.setActivity(`🎵 ${PREFIX}help`);
});

// ── Message handler ──────────────────────────────────────────
client.on('messageCreate', async (message) => {
  if (message.author.bot) return;

  const guildId  = message.guild?.id;
  const authorId = message.author.id;
  const isOwner  = authorId === OWNER_ID;

  let content;
  if (message.content.startsWith(PREFIX)) {
    content = message.content.slice(PREFIX.length).trim();
  } else if (isOwner || noPrefixUsers.get(guildId)?.has(authorId)) {
    content = message.content.trim();
  } else return;

  if (!content) return;
  const args    = content.split(/ +/);
  const command = args.shift().toLowerCase();

  // ── OWNER: grant ─────────────────────────────────────────
  if (command === 'grant') {
    if (!isOwner) return message.reply(`🔒 Only **${BOT_NAME}'s owner** can do this.`);
    const target = message.mentions.users.first();
    if (!target) return message.reply('❌ Usage: `!grant @user`');
    if (!noPrefixUsers.has(guildId)) noPrefixUsers.set(guildId, new Set());
    noPrefixUsers.get(guildId).add(target.id);
    return message.reply(`✅ **${target.username}** can now use commands without \`${PREFIX}\`!`);
  }

  // ── OWNER: revoke ────────────────────────────────────────
  if (command === 'revoke') {
    if (!isOwner) return message.reply(`🔒 Only **${BOT_NAME}'s owner** can do this.`);
    const target = message.mentions.users.first();
    if (!target) return message.reply('❌ Usage: `!revoke @user`');
    noPrefixUsers.get(guildId)?.delete(target.id);
    return message.reply(`✅ Removed no-prefix access from **${target.username}**.`);
  }

  // ── OWNER: noprefix list ─────────────────────────────────
  if (command === 'noprefix') {
    if (!isOwner) return message.reply(`🔒 Only **${BOT_NAME}'s owner** can do this.`);
    const set = noPrefixUsers.get(guildId);
    if (!set?.size) return message.reply('📭 No users have no-prefix access.');
    return message.reply(`🎟️ **No-prefix users:** ${[...set].map(id => `<@${id}>`).join(', ')}`);
  }

  // ── PLAY ─────────────────────────────────────────────────
  if (command === 'play' || command === 'p') {
    if (!args.length) return message.reply('❌ Provide a song name or YouTube URL.\nUsage: `!play <song>`');

    const voiceChannel = message.member?.voice?.channel;
    if (!voiceChannel) return message.reply('❌ Join a voice channel first!');

    const perms = voiceChannel.permissionsFor(client.user);
    if (!perms.has('Connect') || !perms.has('Speak'))
      return message.reply('❌ I need **Connect** and **Speak** permissions!');

    const query = args.join(' ');
    const searching = await message.channel.send(`🔍 Searching **${query}**...`);

    try {
      let url, title, duration = '?:??', thumbnail = '';

      const isURL = query.startsWith('http');

      if (isURL) {
        const type = await playdl.validate(query);
        if (!type || type === 'search') return searching.edit('❌ Invalid URL!');

        const info = await playdl.video_info(query);
        url       = query;
        title     = info.video_details.title;
        duration  = formatDuration(info.video_details.durationInSec);
        thumbnail = info.video_details.thumbnails?.[0]?.url ?? '';
      } else {
        const results = await playdl.search(query, { source: { youtube: 'video' }, limit: 5 });
        if (!results?.length) return searching.edit('❌ No results found! Try a different search.');
        const video = results[0];
        url       = video.url;
        title     = video.title;
        duration  = formatDuration(video.durationInSec);
        thumbnail = video.thumbnails?.[0]?.url ?? '';
      }

      const song = { url, title, duration, thumbnail, requestedBy: message.author.username };

      let queue = queues.get(guildId);
      if (!queue) {
        const player = createAudioPlayer();
        queue = { songs: [], player, connection: null, textChannel: message.channel };
        queues.set(guildId, queue);

        player.on(AudioPlayerStatus.Idle, () => {
          queue.songs.shift();
          if (queue.songs.length > 0) {
            playSong(guildId, queue.songs[0]);
          } else {
            queue.textChannel.send(`✅ Queue finished! ${BOT_NAME} is leaving.`);
            setTimeout(() => { queue.connection?.destroy(); queues.delete(guildId); }, 3000);
          }
        });

        player.on('error', err => {
          console.error('Player error:', err.message);
          queue.textChannel.send(`❌ Playback error: ${err.message}`);
          queue.songs.shift();
          if (queue.songs.length > 0) playSong(guildId, queue.songs[0]);
        });
      }

      queue.songs.push(song);
      queue.textChannel = message.channel;

      if (!queue.connection || queue.connection.state.status === VoiceConnectionStatus.Destroyed) {
        const conn = joinVoiceChannel({
          channelId: voiceChannel.id,
          guildId,
          adapterCreator: message.guild.voiceAdapterCreator,
          selfDeaf: true,
        });
        queue.connection = conn;
        conn.subscribe(queue.player);
      }

      if (queue.songs.length === 1) {
        await searching.edit(`▶️ Now playing: **${title}** \`[${duration}]\` — ${message.author.username}`);
        playSong(guildId, song);
      } else {
        await searching.edit(`➕ Added to queue: **${title}** \`[${duration}]\` — #${queue.songs.length}`);
      }

    } catch (err) {
      console.error('Play error:', err);
      searching.edit(`❌ Error: ${err.message}`);
    }
  }

  // ── SKIP ─────────────────────────────────────────────────
  else if (command === 'skip' || command === 's') {
    const queue = queues.get(guildId);
    if (!queue?.songs.length) return message.reply('❌ Nothing is playing!');
    queue.player.stop();
    message.channel.send('⏭️ Skipped!');
  }

  // ── STOP ─────────────────────────────────────────────────
  else if (command === 'stop') {
    const queue = queues.get(guildId);
    if (!queue) return message.reply('❌ Nothing is playing!');
    queue.songs = [];
    queue.player.stop();
    queue.connection?.destroy();
    queues.delete(guildId);
    message.channel.send('⏹️ Stopped and cleared queue.');
  }

  // ── PAUSE ────────────────────────────────────────────────
  else if (command === 'pause') {
    const queue = queues.get(guildId);
    if (!queue) return message.reply('❌ Nothing is playing!');
    queue.player.pause();
    message.channel.send('⏸️ Paused.');
  }

  // ── RESUME ───────────────────────────────────────────────
  else if (command === 'resume' || command === 'r') {
    const queue = queues.get(guildId);
    if (!queue) return message.reply('❌ Nothing is paused!');
    queue.player.unpause();
    message.channel.send('▶️ Resumed.');
  }

  // ── QUEUE ────────────────────────────────────────────────
  else if (command === 'queue' || command === 'q') {
    const queue = queues.get(guildId);
    if (!queue?.songs.length) return message.reply('📭 Queue is empty.');
    const list = queue.songs
      .map((s, i) => `${i === 0 ? '▶️' : `\`${i}.\``} **${s.title}** \`[${s.duration}]\` — ${s.requestedBy}`)
      .join('\n');
    message.channel.send(`🎵 **Queue — ${queue.songs.length} song(s):**\n${list}`);
  }

  // ── NOW PLAYING ──────────────────────────────────────────
  else if (command === 'np' || command === 'nowplaying') {
    const queue = queues.get(guildId);
    if (!queue?.songs.length) return message.reply('❌ Nothing is playing!');
    const s = queue.songs[0];
    message.channel.send(`🎵 Now playing: **${s.title}** \`[${s.duration}]\` — ${s.requestedBy}`);
  }

  // ── LEAVE ────────────────────────────────────────────────
  else if (command === 'leave' || command === 'disconnect' || command === 'dc') {
    const queue = queues.get(guildId);
    if (queue) {
      queue.songs = [];
      queue.player.stop();
      queue.connection?.destroy();
      queues.delete(guildId);
    }
    message.channel.send(`👋 ${BOT_NAME} disconnected.`);
  }

  // ── HELP ─────────────────────────────────────────────────
  else if (command === 'help') {
    message.channel.send(`
🎭 **${BOT_NAME} — Command List**

🎵 **Music**
\`${PREFIX}play <song/url>\` \`${PREFIX}p\` — Play or queue a song
\`${PREFIX}skip\` \`${PREFIX}s\` — Skip current song
\`${PREFIX}stop\` — Stop & clear queue
\`${PREFIX}pause\` — Pause playback
\`${PREFIX}resume\` \`${PREFIX}r\` — Resume playback
\`${PREFIX}queue\` \`${PREFIX}q\` — Show queue
\`${PREFIX}np\` — Now playing
\`${PREFIX}leave\` — Disconnect bot

🔒 **Owner Only**
\`${PREFIX}grant @user\` — Give no-prefix access
\`${PREFIX}revoke @user\` — Remove no-prefix access
\`${PREFIX}noprefix\` — List no-prefix users
    `.trim());
  }
});

// ── Play a song ───────────────────────────────────────────────
async function playSong(guildId, song) {
  const queue = queues.get(guildId);
  if (!queue) return;

  try {
    // Refresh play-dl token if expired
    if (playdl.is_expired()) await playdl.refreshToken();

    const source = await playdl.stream(song.url, {
      quality: 2,
      discordPlayerCompatibility: true,
    });

    const resource = createAudioResource(source.stream, {
      inputType: source.type,
      inlineVolume: true,
    });

    resource.volume?.setVolume(0.8);
    queue.player.play(resource);

  } catch (err) {
    console.error('Stream error:', err.message);
    queue.textChannel.send(`❌ Could not stream **${song.title}**: ${err.message}\nSkipping...`);
    queue.songs.shift();
    if (queue.songs.length > 0) playSong(guildId, queue.songs[0]);
  }
}

// ── Format seconds to m:ss ────────────────────────────────────
function formatDuration(sec) {
  if (!sec) return '?:??';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

client.login(process.env.DISCORD_TOKEN);
