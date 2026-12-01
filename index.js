const {
  Client,
  GatewayIntentBits,
  Partials,
  AuditLogEvent,
  PermissionsBitField,
  ChannelType,
  ActionRowBuilder,
  UserSelectMenuBuilder,
  StringSelectMenuBuilder,
  SlashCommandBuilder,
  REST,
  Routes,
  EmbedBuilder
} = require('discord.js');
const fs = require('fs');
const path = require('path');

// ==========================================
// إعدادات البوت (عدّل القيم هنا مباشرة)
// ==========================================
const CONFIG = {
  TOKEN: 'PUT_YOUR_BOT_TOKEN_HERE',
  CLIENT_ID: 'PUT_YOUR_CLIENT_ID_HERE',
  PREFIX: '!',
  LOG_CHANNEL_NAME: 'security-log',
  DATA_FILE: path.join(__dirname, 'security-data.json'),

  // الأشخاص أو الرتب (فوق الحماية) - البوت لا يعارضهم أبداً
  ABOVE_SECURITY_USERS: [
    // 'YOUR_USER_ID_HERE',
  ],
  ABOVE_SECURITY_ROLES: [
    // 'YOUR_TRUSTED_ROLE_ID_HERE',
  ],

  // حماية الروابط
  ANTI_LINKS: true,
  LINK_REGEX: /(https?:\/\/[^\s]+)|(www\.[^\s]+)|(discord\.gg\/[^\s]+)|(discordapp\.com\/invite\/[^\s]+)/i,

  // أقصى عدد إجراءات قبل سحب الرتب (1 = من أول مرة)
  MAX_STRIKES: 1
};

// ==========================================
// تهيئة العميل وحفظ البيانات
// ==========================================
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildWebhooks
  ],
  partials: [Partials.Channel, Partials.Message, Partials.GuildMember]
});

function loadData() {
  if (!fs.existsSync(CONFIG.DATA_FILE)) {
    const initial = {
      logChannels: {}, // guildId: channelId
      whitelist: {},   // guildId: { userId: ['rooms', 'roles', ...] }
      strikes: {}      // guildId_userId_type: count
    };
    fs.writeFileSync(CONFIG.DATA_FILE, JSON.stringify(initial, null, 2));
    return initial;
  }
  try {
    return JSON.parse(fs.readFileSync(CONFIG.DATA_FILE, 'utf8'));
  } catch {
    return { logChannels: {}, whitelist: {}, strikes: {} };
  }
}

let db = loadData();
function saveData() {
  fs.writeFileSync(CONFIG.DATA_FILE, JSON.stringify(db, null, 2));
}

// ذاكرة مؤقتة لحفظ بيانات الرومات والرتب قبل التعديل أو الحذف
const channelCache = new Map(); // channelId -> snapshot
const roleCache = new Map();    // roleId -> snapshot
const pendingWhitelistSessions = new Map(); // sessionKey -> { guildId, targetUserId }

function snapshotChannel(channel) {
  if (!channel || !channel.guild) return;
  channelCache.set(channel.id, {
    name: channel.name,
    type: channel.type,
    topic: channel.topic || null,
    nsfw: Boolean(channel.nsfw),
    bitrate: channel.bitrate || null,
    userLimit: channel.userLimit || null,
    rateLimitPerUser: channel.rateLimitPerUser || 0,
    parentId: channel.parentId || null,
    position: channel.position ?? 0,
    permissionOverwrites: channel.permissionOverwrites
      ? channel.permissionOverwrites.cache.map(ow => ({
          id: ow.id,
          type: ow.type,
          allow: ow.allow.bitfield.toString(),
          deny: ow.deny.bitfield.toString()
        }))
      : []
  });
}

function snapshotRole(role) {
  if (!role || !role.guild) return;
  roleCache.set(role.id, {
    name: role.name,
    color: role.color,
    hoist: role.hoist,
    permissions: role.permissions.bitfield.toString(),
    mentionable: role.mentionable,
    position: role.position
  });
}

// ==========================================
// فحص (فوق الحماية) و (الوايت لست)
// ==========================================
async function isAboveSecurity(guild, userId) {
  if (!guild || !userId) return false;
  if (userId === client.user.id) return true;
  if (userId === guild.ownerId) return true;
  if (CONFIG.ABOVE_SECURITY_USERS.includes(userId)) return true;

  const member = guild.members.cache.get(userId) || await guild.members.fetch(userId).catch(() => null);
  if (!member) return false;

  return member.roles.cache.some(r => CONFIG.ABOVE_SECURITY_ROLES.includes(r.id));
}

function hasWhitelist(guildId, userId, category) {
  const guildWL = db.whitelist[guildId];
  if (!guildWL || !guildWL[userId]) return false;
  const list = guildWL[userId];
  return list.includes('all') || list.includes(category);
}

async function isExempt(guild, userId, category) {
  if (await isAboveSecurity(guild, userId)) return true;
  if (category && hasWhitelist(guild.id, userId, category)) return true;
  return false;
}

// ==========================================
// نظام اللوق (إنشاء الروم تلقائياً + إرسال السجل)
// ==========================================
async function getOrCreateLogChannel(guild) {
  if (!guild) return null;

  const savedId = db.logChannels[guild.id];
  if (savedId) {
    const existing = guild.channels.cache.get(savedId) || await guild.channels.fetch(savedId).catch(() => null);
    if (existing) return existing;
  }

  const byName = guild.channels.cache.find(
    c => c.name === CONFIG.LOG_CHANNEL_NAME && c.type === ChannelType.GuildText
  );
  if (byName) {
    db.logChannels[guild.id] = byName.id;
    saveData();
    return byName;
  }

  try {
    const created = await guild.channels.create({
      name: CONFIG.LOG_CHANNEL_NAME,
      type: ChannelType.GuildText,
      reason: 'إنشاء روم لوق الحماية تلقائياً'
    });
    db.logChannels[guild.id] = created.id;
    saveData();
    return created;
  } catch {
    return null;
  }
}

async function sendLog(guild, title, description, color = 0xff3b30) {
  const logChannel = await getOrCreateLogChannel(guild);
  if (!logChannel) return;

  const embed = new EmbedBuilder()
    .setTitle(title)
    .setDescription(description)
    .setColor(color)
    .setTimestamp();

  await logChannel.send({ embeds: [embed] }).catch(() => {});
}

// ==========================================
// سحب الرتب من المخالف
// ==========================================
async function stripRoles(guild, userId, reason) {
  if (!guild || !userId || userId === client.user.id || userId === guild.ownerId) {
    return { stripped: [], failed: [] };
  }
  if (await isAboveSecurity(guild, userId)) {
    return { stripped: [], failed: [] };
  }

  const member = guild.members.cache.get(userId) || await guild.members.fetch(userId).catch(() => null);
  if (!member) return { stripped: [], failed: [] };

  const botMember = guild.members.me || await guild.members.fetchMe().catch(() => null);
  const botHighest = botMember?.roles.highest.position ?? 0;

  const removableRoles = member.roles.cache.filter(role => {
    if (role.id === guild.id) return false; // @everyone
    if (role.managed) return false;        // رتب البوتات/التكاملات
    return role.position < botHighest;
  });

  const stripped = [];
  const failed = [];

  for (const [, role] of removableRoles) {
    try {
      await member.roles.remove(role, reason);
      stripped.push(role.name);
    } catch {
      failed.push(role.name);
    }
  }

  return { stripped, failed };
}

async function handlePunishment(guild, executorId, category, actionLabel, extraDetails = '') {
  const key = `${guild.id}_${executorId}_${category}`;
  const currentStrikes = (db.strikes[key] || 0) + 1;
  db.strikes[key] = currentStrikes;
  saveData();

  let roleInfo = '';
  if (currentStrikes >= CONFIG.MAX_STRIKES) {
    db.strikes[key] = 0;
    saveData();
    const { stripped } = await stripRoles(guild, executorId, `مخالفة حماية: ${actionLabel}`);
    roleInfo = stripped.length
      ? `\n**الرتب المسحوبة:** ${stripped.join(', ')}`
      : '\n**الرتب المسحوبة:** لا يوجد أو رتبته أعلى من البوت';
  }

  await sendLog(
    guild,
    `🚨 تنبيه حماية: ${actionLabel}`,
    `**المنفذ:** <@${executorId}> (\`${executorId}\`)${roleInfo}${extraDetails ? `\n${extraDetails}` : ''}`
  );
}

// ==========================================
// جلب المنفذ من Audit Log بأمان
// ==========================================
async function fetchExecutor(guild, auditType, targetId = null) {
  try {
    const logs = await guild.fetchAuditLogs({ type: auditType, limit: 5 });
    const now = Date.now();
    const entry = logs.entries.find(e => {
      const recent = now - e.createdTimestamp < 8000;
      if (!recent) return false;
      if (targetId && e.target && e.target.id !== targetId) return false;
      return true;
    });
    return entry?.executor || null;
  } catch {
    return null;
  }
}

// ==========================================
// جاهزية البوت وتسجيل أوامر السلاش (/)
// ==========================================
client.once('ready', async () => {
  console.log(`✅ Logged in as ${client.user.tag}`);

  for (const [, guild] of client.guilds.cache) {
    await getOrCreateLogChannel(guild);
    guild.channels.cache.forEach(snapshotChannel);
    guild.roles.cache.forEach(snapshotRole);
  }

  const commands = [
    new SlashCommandBuilder()
      .setName('whitelist')
      .setDescription('إدارة الوايت لست لعضو معين في أقسام الحماية')
      .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator),
    new SlashCommandBuilder()
      .setName('whitelist-list')
      .setDescription('عرض قائمة الوايت لست الحالية في السيرفر')
      .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator),
    new SlashCommandBuilder()
      .setName('whitelist-remove')
      .setDescription('إزالة عضو من الوايت لست')
      .addUserOption(opt =>
        opt.setName('user').setDescription('العضو المراد إزالته').setRequired(true)
      )
      .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator)
  ].map(c => c.toJSON());

  try {
    const rest = new REST({ version: '10' }).setToken(CONFIG.TOKEN);
    await rest.put(Routes.applicationCommands(CONFIG.CLIENT_ID), { body: commands });
    console.log('✅ Slash commands registered.');
  } catch (err) {
    console.error('❌ Failed to register slash commands:', err);
  }
});

// ==========================================
// 1. حماية الرومات (إنشاء، حذف، تعديل)
// ==========================================
client.on('channelCreate', async channel => {
  if (!channel.guild) return;
  snapshotChannel(channel);

  const executor = await fetchExecutor(channel.guild, AuditLogEvent.ChannelCreate, channel.id);
  if (!executor || executor.id === client.user.id) return;

  if (await isExempt(channel.guild, executor.id, 'rooms')) {
    await sendLog(
      channel.guild,
      '✅ سجل الرومات (مسموح)',
      `**المنفذ:** <@${executor.id}>\n**الإجراء:** إنشاء روم <#${channel.id}> (\`${channel.name}\`)`,
      0x34c759
    );
    return;
  }

  const deletedName = channel.name;
  await channel.delete('حماية السيرفر: منع إنشاء الرومات بدون إذن').catch(() => {});
  await handlePunishment(
    channel.guild,
    executor.id,
    'rooms',
    'إنشاء روم مخالف',
    `**الروم المحذوف:** \`${deletedName}\``
  );
});

client.on('channelDelete', async channel => {
  if (!channel.guild) return;

  const executor = await fetchExecutor(channel.guild, AuditLogEvent.ChannelDelete, channel.id);
  const snap = channelCache.get(channel.id);
  channelCache.delete(channel.id);

  if (!executor || executor.id === client.user.id) return;

  if (await isExempt(channel.guild, executor.id, 'rooms')) {
    await sendLog(
      channel.guild,
      '🗑️ سجل الرومات (مسموح)',
      `**المنفذ:** <@${executor.id}>\n**الإجراء:** حذف روم \`${channel.name}\` (بقي محذوفاً)`,
      0xff9f0a
    );
    return;
  }

  let recreatedChannel = null;
  try {
    recreatedChannel = await channel.guild.channels.create({
      name: snap?.name || channel.name,
      type: snap?.type ?? channel.type,
      topic: snap?.topic ?? undefined,
      nsfw: snap?.nsfw ?? false,
      bitrate: snap?.bitrate ?? undefined,
      userLimit: snap?.userLimit ?? undefined,
      rateLimitPerUser: snap?.rateLimitPerUser ?? 0,
      parent: snap?.parentId ?? undefined,
      position: snap?.position ?? undefined,
      permissionOverwrites: snap?.permissionOverwrites?.map(ow => ({
        id: ow.id,
        type: ow.type,
        allow: BigInt(ow.allow),
        deny: BigInt(ow.deny)
      })),
      reason: 'حماية السيرفر: إعادة إنشاء روم محذوف'
    });
    snapshotChannel(recreatedChannel);
  } catch {}

  await handlePunishment(
    channel.guild,
    executor.id,
    'rooms',
    'حذف روم مخالف',
    `**الروم:** \`${channel.name}\`${recreatedChannel ? `\n**تمت إعادته:** <#${recreatedChannel.id}>` : ''}`
  );
});

client.on('channelUpdate', async (oldChannel, newChannel) => {
  if (!newChannel.guild) return;

  const oldName = oldChannel.name || channelCache.get(newChannel.id)?.name;
  snapshotChannel(newChannel);

  const executor = await fetchExecutor(newChannel.guild, AuditLogEvent.ChannelUpdate, newChannel.id);
  if (!executor || executor.id === client.user.id) return;

  if (await isExempt(newChannel.guild, executor.id, 'rooms')) {
    if (oldName && oldName !== newChannel.name) {
      await sendLog(
        newChannel.guild,
        '✏️ تعديل روم (مسموح)',
        `**المنفذ:** <@${executor.id}>\n**الروم:** <#${newChannel.id}>\n**الاسم:** \`${oldName}\` ⬅️ \`${newChannel.name}\``,
        0x34c759
      );
    }
    return;
  }

  let reverted = false;
  if (oldName && oldName !== newChannel.name) {
    await newChannel.setName(oldName, 'حماية السيرفر: إرجاع اسم الروم السابق').catch(() => {});
    reverted = true;
  }

  await handlePunishment(
    newChannel.guild,
    executor.id,
    'rooms',
    'تعديل روم مخالف',
    `**الروم:** <#${newChannel.id}>${reverted ? `\n**تم إرجاع الاسم إلى:** \`${oldName}\`` : ''}`
  );
});

// ==========================================
// 2. حماية الرتب (إنشاء، حذف، تعديل)
// ==========================================
client.on('roleCreate', async role => {
  snapshotRole(role);
  const executor = await fetchExecutor(role.guild, AuditLogEvent.RoleCreate, role.id);
  if (!executor || executor.id === client.user.id) return;

  if (await isExempt(role.guild, executor.id, 'roles')) {
    await sendLog(
      role.guild,
      '🛡️ إنشاء رتبة (مسموح)',
      `**المنفذ:** <@${executor.id}>\n**الرتبة:** \`${role.name}\``,
      0x34c759
    );
    return;
  }

  await role.delete('حماية السيرفر: منع إنشاء الرتب بدون إذن').catch(() => {});
  await handlePunishment(role.guild, executor.id, 'roles', 'إنشاء رتبة مخالفة', `**الرتبة:** \`${role.name}\``);
});

client.on('roleDelete', async role => {
  const snap = roleCache.get(role.id);
  roleCache.delete(role.id);

  const executor = await fetchExecutor(role.guild, AuditLogEvent.RoleDelete, role.id);
  if (!executor || executor.id === client.user.id) return;

  if (await isExempt(role.guild, executor.id, 'roles')) {
    await sendLog(
      role.guild,
      '🛡️ حذف رتبة (مسموح)',
      `**المنفذ:** <@${executor.id}>\n**الرتبة:** \`${role.name}\` (بقيت محذوفة)`,
      0xff9f0a
    );
    return;
  }

  let restoredRole = null;
  try {
    restoredRole = await role.guild.roles.create({
      name: snap?.name || role.name,
      color: snap?.color ?? role.color,
      hoist: snap?.hoist ?? role.hoist,
      permissions: snap?.permissions ? BigInt(snap.permissions) : role.permissions,
      mentionable: snap?.mentionable ?? role.mentionable,
      reason: 'حماية السيرفر: إعادة رتبة محذوفة'
    });
    snapshotRole(restoredRole);
  } catch {}

  await handlePunishment(
    role.guild,
    executor.id,
    'roles',
    'حذف رتبة مخالفة',
    `**الرتبة:** \`${role.name}\`${restoredRole ? `\n**تمت إعادتها:** \`${restoredRole.name}\`` : ''}`
  );
});

client.on('roleUpdate', async (oldRole, newRole) => {
  const prevSnap = roleCache.get(newRole.id);
  const oldName = oldRole.name || prevSnap?.name;
  const oldColor = oldRole.color ?? prevSnap?.color;
  const oldHoist = oldRole.hoist ?? prevSnap?.hoist;
  const oldPerms = oldRole.permissions?.bitfield ?? (prevSnap?.permissions ? BigInt(prevSnap.permissions) : null);

  snapshotRole(newRole);

  const executor = await fetchExecutor(newRole.guild, AuditLogEvent.RoleUpdate, newRole.id);
  if (!executor || executor.id === client.user.id) return;

  if (await isExempt(newRole.guild, executor.id, 'roles')) {
    await sendLog(
      newRole.guild,
      '🛡️ تعديل رتبة (مسموح)',
      `**المنفذ:** <@${executor.id}>\n**الرتبة:** <@&${newRole.id}> (\`${newRole.name}\`)`,
      0x34c759
    );
    return;
  }

  try {
    await newRole.edit({
      name: oldName || newRole.name,
      color: oldColor ?? newRole.color,
      hoist: oldHoist ?? newRole.hoist,
      permissions: oldPerms ?? newRole.permissions,
      reason: 'حماية السيرفر: إرجاع إعدادات الرتبة السابقة'
    });
  } catch {}

  await handlePunishment(
    newRole.guild,
    executor.id,
    'roles',
    'تعديل رتبة مخالفة',
    `**الرتبة:** <@&${newRole.id}>\n**الاسم السابق:** \`${oldName || newRole.name}\``
  );
});

// ==========================================
// 3. حماية اسم السيرفر
// ==========================================
client.on('guildUpdate', async (oldGuild, newGuild) => {
  if (oldGuild.name === newGuild.name) return;

  const executor = await fetchExecutor(newGuild, AuditLogEvent.GuildUpdate, newGuild.id);
  if (!executor || executor.id === client.user.id) return;

  if (await isExempt(newGuild, executor.id, 'guild')) {
    await sendLog(
      newGuild,
      '🏠 تغيير اسم السيرفر (مسموح)',
      `**المنفذ:** <@${executor.id}>\n**الاسم:** \`${oldGuild.name}\` ⬅️ \`${newGuild.name}\``,
      0x34c759
    );
    return;
  }

  await newGuild.setName(oldGuild.name, 'حماية السيرفر: إرجاع اسم السيرفر السابق').catch(() => {});
  await handlePunishment(
    newGuild,
    executor.id,
    'guild',
    'تغيير اسم السيرفر',
    `**الاسم السابق:** \`${oldGuild.name}\`\n**الاسم المحاول:** \`${newGuild.name}\``
  );
});

// ==========================================
// 4. حماية إنشاء الويب هوك (Webhooks)
// ==========================================
client.on('webhookUpdate', async channel => {
  if (!channel.guild) return;

  const executor = await fetchExecutor(channel.guild, AuditLogEvent.WebhookCreate);
  if (!executor || executor.id === client.user.id) return;

  if (await isExempt(channel.guild, executor.id, 'webhooks')) {
    await sendLog(
      channel.guild,
      '🪝 إنشاء ويب هوك (مسموح)',
      `**المنفذ:** <@${executor.id}>\n**الروم:** <#${channel.id}>`,
      0x34c759
    );
    return;
  }

  const webhooks = await channel.guild.fetchWebhooks().catch(() => null);
  if (webhooks) {
    for (const [, wh] of webhooks) {
      if (wh.owner && wh.owner.id === executor.id) {
        await wh.delete('حماية السيرفر: حذف ويب هوك غير مصرح').catch(() => {});
      }
    }
  }

  await handlePunishment(
    channel.guild,
    executor.id,
    'webhooks',
    'إنشاء ويب هوك مخالف',
    `**الروم:** <#${channel.id}>`
  );
});

// ==========================================
// 5. حماية دخول البوتات (Anti-Bot)
// ==========================================
client.on('guildMemberAdd', async member => {
  if (!member.user.bot) return;

  const executor = await fetchExecutor(member.guild, AuditLogEvent.BotAdd, member.id);
  if (!executor || executor.id === client.user.id) return;

  if (await isExempt(member.guild, executor.id, 'bots')) {
    await sendLog(
      member.guild,
      '🤖 دخول بوت (مسموح)',
      `**البوت:** <@${member.id}> (\`${member.user.tag}\`)\n**أدخله:** <@${executor.id}>`,
      0x34c759
    );
    return;
  }

  await member.kick('حماية السيرفر: طرد بوت غير مصرح').catch(() => {});
  await handlePunishment(
    member.guild,
    executor.id,
    'bots',
    'إدخال بوت مخالف',
    `**البوت المطرود:** \`${member.user.tag}\` (\`${member.id}\`)`
  );
});

// ==========================================
// 6. حماية الروابط + أوامر البادئة (!)
// ==========================================
client.on('messageCreate', async message => {
  if (!message.guild || message.author.bot) return;

  // حماية الروابط
  if (CONFIG.ANTI_LINKS && CONFIG.LINK_REGEX.test(message.content)) {
    const exempt = await isExempt(message.guild, message.author.id, 'links');
    if (!exempt) {
      await message.delete().catch(() => {});
      const warnMsg = await message.channel
        .send({ content: `⚠️ <@${message.author.id}> غير مسموح بإرسال الروابط هنا.` })
        .catch(() => null);
      if (warnMsg) setTimeout(() => warnMsg.delete().catch(() => {}), 4000);

      await sendLog(
        message.guild,
        '🔗 حذف رابط مخالف',
        `**المرسل:** <@${message.author.id}>\n**الروم:** <#${message.channel.id}>\n**المحتوى:** \`${message.content.slice(0, 300)}\``
      );
      return;
    }
  }

  // أوامر البادئة (!)
  if (!message.content.startsWith(CONFIG.PREFIX)) return;
  if (!(await isAboveSecurity(message.guild, message.author.id))) return;

  const args = message.content.slice(CONFIG.PREFIX.length).trim().split(/\s+/);
  const cmd = args.shift()?.toLowerCase();

  if (cmd === 'whitelist' || cmd === 'wl') {
    const row = new ActionRowBuilder().addComponents(
      new UserSelectMenuBuilder()
        .setCustomId(`wl_select_user:${message.author.id}`)
        .setPlaceholder('اختر العضو الذي تريد إعطائه وايت لست')
    );
    await message.reply({ content: 'اختر الشخص أولاً:', components: [row] });
  } else if (cmd === 'whitelist-list' || cmd === 'wllist') {
    const guildWL = db.whitelist[message.guild.id] || {};
    const entries = Object.entries(guildWL);
    if (!entries.length) return message.reply('لا يوجد أعضاء في الوايت لست حالياً.');
    const lines = entries.map(([uid, cats]) => `• <@${uid}>: \`${cats.join(', ')}\``);
    await message.reply(lines.join('\n'));
  } else if (cmd === 'whitelist-remove' || cmd === 'wlremove') {
    const targetId = args[0]?.replace(/[<@!>]/g, '');
    if (!targetId || !db.whitelist[message.guild.id]?.[targetId]) {
      return message.reply('حدد منشن أو آيدي عضو موجود في الوايت لست.');
    }
    delete db.whitelist[message.guild.id][targetId];
    saveData();
    await sendLog(
      message.guild,
      '♻️ إزالة من الوايت لست',
      `**المسؤول:** <@${message.author.id}>\n**العضو:** <@${targetId}>`,
      0xff9f0a
    );
    await message.reply(`تمت إزالة <@${targetId}> من الوايت لست.`);
  }
});

// ==========================================
// 7. واجهة الوايت لست التفاعلية (سلاش / + بيرفكس !)
// ==========================================
client.on('interactionCreate', async interaction => {
  if (interaction.isChatInputCommand()) {
    if (!(await isAboveSecurity(interaction.guild, interaction.user.id))) {
      return interaction.reply({ content: 'هذا الأمر مخصص لمن هم فوق الحماية فقط.', ephemeral: true });
    }

    if (interaction.commandName === 'whitelist') {
      const row = new ActionRowBuilder().addComponents(
        new UserSelectMenuBuilder()
          .setCustomId(`wl_select_user:${interaction.user.id}`)
          .setPlaceholder('اختر العضو الذي تريد إعطائه وايت لست')
      );
      return interaction.reply({ content: 'اختر العضو أولاً:', components: [row], ephemeral: true });
    }

    if (interaction.commandName === 'whitelist-list') {
      const guildWL = db.whitelist[interaction.guild.id] || {};
      const entries = Object.entries(guildWL);
      if (!entries.length) {
        return interaction.reply({ content: 'لا يوجد أعضاء في الوايت لست حالياً.', ephemeral: true });
      }
      const lines = entries.map(([uid, cats]) => `• <@${uid}>: \`${cats.join(', ')}\``);
      return interaction.reply({ content: lines.join('\n'), ephemeral: true });
    }

    if (interaction.commandName === 'whitelist-remove') {
      const target = interaction.options.getUser('user', true);
      if (db.whitelist[interaction.guild.id]?.[target.id]) {
        delete db.whitelist[interaction.guild.id][target.id];
        saveData();
        await sendLog(
          interaction.guild,
          '♻️ إزالة من الوايت لست',
          `**المسؤول:** <@${interaction.user.id}>\n**العضو:** <@${target.id}>`,
          0xff9f0a
        );
      }
      return interaction.reply({ content: `تم تحديث الوايت لست وإزالة <@${target.id}>.`, ephemeral: true });
    }
  }

  if (interaction.isUserSelectMenu() && interaction.customId.startsWith('wl_select_user:')) {
    const ownerId = interaction.customId.split(':')[1];
    if (interaction.user.id !== ownerId || !(await isAboveSecurity(interaction.guild, interaction.user.id))) {
      return interaction.reply({ content: 'غير مصرح لك.', ephemeral: true });
    }

    const chosenUserId = interaction.values[0];
    pendingWhitelistSessions.set(interaction.user.id, {
      guildId: interaction.guild.id,
      targetUserId: chosenUserId
    });

    const menuRow = new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId('wl_select_categories')
        .setPlaceholder('وش تبي تعطيه وايت لست فيه؟')
        .setMinValues(1)
        .setMaxValues(7)
        .addOptions([
          { label: 'الرومات (إنشاء / حذف / تعديل)', value: 'rooms' },
          { label: 'الرتب (إنشاء / حذف / تعديل)', value: 'roles' },
          { label: 'اسم السيرفر', value: 'guild' },
          { label: 'الويب هوك (Webhooks)', value: 'webhooks' },
          { label: 'دخول البوتات (Bots)', value: 'bots' },
          { label: 'الروابط (Links)', value: 'links' },
          { label: 'وايت لست شامل (All)', value: 'all' }
        ])
    );

    return interaction.update({
      content: `اخترت <@${chosenUserId}> — وش تبي فيه وايت لست؟`,
      components: [menuRow]
    });
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'wl_select_categories') {
    const session = pendingWhitelistSessions.get(interaction.user.id);
    if (!session) {
      return interaction.update({ content: 'انتهت الجلسة، أعد تشغيل الأمر.', components: [] });
    }

    const { guildId, targetUserId } = session;
    pendingWhitelistSessions.delete(interaction.user.id);

    if (!db.whitelist[guildId]) db.whitelist[guildId] = {};
    const existing = new Set(db.whitelist[guildId][targetUserId] || []);
    for (const val of interaction.values) existing.add(val);
    db.whitelist[guildId][targetUserId] = [...existing];
    saveData();

    await sendLog(
      interaction.guild,
      '✅ تحديث الوايت لست',
      `**المسؤول:** <@${interaction.user.id}>\n**العضو:** <@${targetUserId}>\n**الصلاحيات المضافة:** \`${interaction.values.join(', ')}\``,
      0x34c759
    );

    return interaction.update({
      content: `تم إعطاء <@${targetUserId}> وايت لست في: \`${interaction.values.join(', ')}\``,
      components: []
    });
  }
});

client.login(CONFIG.TOKEN);
