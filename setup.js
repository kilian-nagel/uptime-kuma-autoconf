/*
 * Uptime Kuma automated setup
 * This script will :
 *  - creates the admin user (if the instance is not initialised yet)
 *  - logs in
 *  - creates the monitors listed in UPTIME_KUMA_MONITORS
 * the script is indempotent
 */

const { io } = require("socket.io-client");

const PORT = parseInt(process.env.UPTIME_KUMA_PORT || process.env.PORT || "3001", 10);
const HOST = process.env.UPTIME_KUMA_SETUP_HOST || "127.0.0.1";
const URL = `http://${HOST}:${PORT}`;

const USERNAME = process.env.UPTIME_KUMA_ADMIN_USERNAME || "admin";
const PASSWORD = process.env.UPTIME_KUMA_ADMIN_PASSWORD;

// Discord webhook used to notify when a monitor goes down
const DISCORD_WEBHOOK_URL = process.env.UPTIME_KUMA_DISCORD_WEBHOOK_URL || "";
const DISCORD_NOTIFICATION_NAME = process.env.UPTIME_KUMA_DISCORD_NOTIFICATION_NAME || "Discord";

// How long to keep trying to reach the server before giving up (in seconds).
const CONNECT_TIMEOUT = parseInt(process.env.UPTIME_KUMA_SETUP_TIMEOUT || "180", 10);

// Default monitor config as of uptime-kuma v2.4.0, it should the same config as the one on the UI.
const monitorDefaults = {
    type: "http",
    name: "",
    parent: null,
    url: "https://",
    wsSubprotocol: "",
    method: "GET",
    protocol: null,
    location: "world",
    ipFamily: null,
    interval: 60,
    retryInterval: 60,
    resendInterval: 0,
    maxretries: 0,
    retryOnlyOnStatusCodeFailure: false,
    notificationIDList: {},
    ignoreTls: false,
    upsideDown: false,
    expiryNotification: false,
    domainExpiryNotification: true,
    maxredirects: 10,
    accepted_statuscodes: ["200-299"],
    saveResponse: false,
    saveErrorResponse: true,
    responseMaxLength: 1024,
    dns_resolve_type: "A",
    dns_resolve_server: "",
    docker_container: "",
    docker_host: null,
    proxyId: null,
    basic_auth_user: "",
    basic_auth_pass: "",
    bearer_token: "",
    mqttUsername: "",
    mqttPassword: "",
    mqttTopic: "",
    mqttWebsocketPath: "",
    mqttSuccessMessage: "",
    mqttCheckType: "keyword",
    authMethod: null,
    oauth_auth_method: "client_secret_basic",
    httpBodyEncoding: "json",
    kafkaProducerBrokers: [],
    kafkaProducerSaslOptions: {
        mechanism: "None",
    },
    cacheBust: false,
    kafkaProducerSsl: false,
    kafkaProducerAllowAutoTopicCreation: false,
    gamedigGivenPortOnly: true,
    gamedigToken: "",
    remote_browser: null,
    screenshot_delay: 0,
    rabbitmqNodes: [],
    rabbitmqUsername: "",
    rabbitmqPassword: "",
    conditions: [],
    system_service_name: "",
};

// Default Discord notification config as of uptime-kuma v2.4.0.
const discordNotificationDefaults = {
    type: "discord",
    name: DISCORD_NOTIFICATION_NAME,
    isDefault: false,
    applyExisting: false,
    discordUsername: "",
    discordWebhookUrl: "",
    discordPrefixMessage: "",
    discordChannelType: "channel",
};

/**
 * Parse the monitor list from the environment.
 * @returns {Array<object>} list of user-supplied monitor configs
 */
function parseMonitors() {
    const raw = process.env.UPTIME_KUMA_MONITORS;
    if (!raw || !raw.trim()) {
        return [];
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        throw new Error(`UPTIME_KUMA_MONITORS is not valid JSON: ${e.message}`);
    }
    if (!Array.isArray(parsed)) {
        throw new Error("UPTIME_KUMA_MONITORS must be a JSON array of monitor objects");
    }
    return parsed;
}

// Promise wrapper around a socket emit event. It will resolve the promise once the server acknowledged
function emit(socket, ...args) {
    return new Promise((resolve) => {
        socket.emit(...args, (res) => resolve(res));
    });
}

/**
 * Emit and wait for an acknowledgement, retrying on timeout.
 * @param {import("socket.io-client").Socket} socket the connected socket
 * @param {number} timeoutMs ack timeout for each attempt in milliseconds
 * @param {number} retries number of attempts before giving up
 * @param {...any} args event name and payload(s)
 * @returns {Promise<any>} resolves with the server's acknowledgement
 */
async function emitWithRetry(socket, timeoutMs, retries, ...args) {
    for (let attempt = 1; attempt <= retries; attempt++) {
        const res = await new Promise((resolve, reject) => {
            socket.timeout(timeoutMs).emit(...args, (err, ack) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(ack);
                }
            });
        }).catch(() => undefined);

        if (res !== undefined) {
            return res;
        }
    }
    throw new Error(`No response for "${args[0]}" after ${retries} attempts`);
}

/**
 * Wait until the socket connects, or reject after CONNECT_TIMEOUT.
 * @param {import("socket.io-client").Socket} socket the socket to wait on
 * @returns {Promise<void>}
 */
function waitForConnect(socket) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`Could not connect to ${URL} within ${CONNECT_TIMEOUT}s`));
        }, CONNECT_TIMEOUT * 1000);

        socket.on("connect", () => {
            clearTimeout(timer);
            resolve();
        });
    });
}

/**
 * Capture the monitorList the server pushes right after login (so we can already existing probes) 
 * @param {import("socket.io-client").Socket} socket the connected socket
 * @returns {{ get: () => object }} accessor for the latest monitor list
 */
function trackMonitorList(socket) {
    let list = {};
    socket.on("monitorList", (data) => {
        list = data || {};
    });
    return { get: () => list };
}

// Track the notificationList pushed after login, to reuse existing notifications.
function trackNotificationList(socket) {
    let list = [];
    socket.on("notificationList", (data) => {
        list = Array.isArray(data) ? data : [];
    });
    return { get: () => list };
}

/**
 * Small delay helper.
 * @param {number} ms milliseconds to wait
 * @returns {Promise<void>}
 */
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// Create the admin user if the instance isn't initialised.
async function setupDatabase(socket) {
    // Retry: the server registers this listener slightly after connect.
    const needSetup = await emitWithRetry(socket, 2000, 30, "needSetup");

    if (needSetup) {
        console.log(`[auto-setup] Creating admin user "${USERNAME}" ...`);
        const res = await emit(socket, "setup", USERNAME, PASSWORD);
        if (!res || !res.ok) {
            throw new Error(`Admin setup failed: ${res && res.msg}`);
        }
        console.log("[auto-setup] Admin user created.");
    } else {
        console.log("[auto-setup] Instance already initialised, skipping admin creation.");
    }
}

// Login as the admin user.
async function login(socket) {
    console.log("[auto-setup] Logging in ...");
    const loginRes = await emit(socket, "login", { username: USERNAME, password: PASSWORD });
    if (!loginRes || !loginRes.ok) {
        throw new Error(`Login failed: ${loginRes && loginRes.msg}`);
    }
    console.log("[auto-setup] Logged in.");

    // Give the server a moment to push the initial monitor/notification lists.
    await sleep(1000);
}

// Create the Discord notification if needed and return its id.
async function ensureDiscordNotification(socket, notificationList) {
    if (!DISCORD_WEBHOOK_URL) {
        return null;
    }

    const existing = notificationList
        .get()
        .find((n) => n.name === DISCORD_NOTIFICATION_NAME);
    if (existing) {
        console.log(`[auto-setup] Discord notification "${DISCORD_NOTIFICATION_NAME}" already exists (id=${existing.id}).`);
        return existing.id;
    }

    const notification = {
        ...discordNotificationDefaults,
        discordWebhookUrl: DISCORD_WEBHOOK_URL,
    };
    const res = await emit(socket, "addNotification", notification, null);
    if (!res || !res.ok) {
        throw new Error(`Failed to create Discord notification: ${res && res.msg}`);
    }
    console.log(`[auto-setup] Created Discord notification "${DISCORD_NOTIFICATION_NAME}" (id=${res.id}).`);
    return res.id;
}

// Monitors: create the configured monitors and wire them to Discord.
async function setupMonitors(socket, monitors, monitorList, notificationList) {
    const discordId = await ensureDiscordNotification(socket, notificationList);
    const notificationIDList = discordId != null ? { [discordId]: true } : {};

    const existingNames = new Set(
        Object.values(monitorList.get()).map((m) => m.name)
    );

    for (const monitor of monitors) {
        if (!monitor.name) {
            console.warn("[auto-setup] Skipping monitor with no name:", JSON.stringify(monitor));
            continue;
        }
        if (existingNames.has(monitor.name)) {
            console.log(`[auto-setup] Monitor "${monitor.name}" already exists, skipping.`);
            continue;
        }

        const payload = { ...monitorDefaults, notificationIDList, ...monitor };
        const res = await emit(socket, "add", payload);
        if (!res || !res.ok) {
            throw new Error(`Failed to add monitor "${monitor.name}": ${res && res.msg}`);
        }
        console.log(`[auto-setup] Added monitor "${monitor.name}" (id=${res.monitorID}).`);
        existingNames.add(monitor.name);
    }
}

// Run the full setup flow
async function main() {
    if (!PASSWORD) {
        throw new Error("UPTIME_KUMA_ADMIN_PASSWORD is required for automated setup");
    }

    const monitors = parseMonitors();

    console.log(`[auto-setup] Connecting to ${URL} ...`);
    const socket = io(URL, {
        transports: ["websocket"],
        reconnection: true,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 3000,
        timeout: 5000,
    });

    const monitorList = trackMonitorList(socket);
    const notificationList = trackNotificationList(socket);

    await waitForConnect(socket);
    console.log("[auto-setup] Connected.");

    await setupDatabase(socket);
    await login(socket);
    await setupMonitors(socket, monitors, monitorList, notificationList);

    console.log("[auto-setup] Done.");
    socket.disconnect();
}

main()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error(`[auto-setup] ERROR: ${err.message}`);
        process.exit(1);
    });
