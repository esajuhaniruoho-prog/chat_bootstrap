import crypto from "crypto";
import fs from "fs/promises";
import path from "path";

const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/;

function makeSessionId() {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const rand = crypto.randomBytes(2).toString("hex");
    return `${stamp}_${rand}`;
}

function summarizeTitle(messages) {
    const firstUser = messages.find((m) => m.role === "user" && m.text.trim());
    if (!firstUser) return "New chat";
    const clean = firstUser.text.replace(/\s+/g, " ").trim();
    return clean.length > 56 ? `${clean.slice(0, 55)}…` : clean;
}

export class ChatStore {
    constructor(chatsDir) {
        this.chatsDir = chatsDir;
    }

    async ensureDir() {
        await fs.mkdir(this.chatsDir, { recursive: true });
    }

    getFilePath(id) {
        if (!SAFE_ID_RE.test(id)) {
            throw new Error(`Invalid chat session ID: ${id}`);
        }
        return path.join(this.chatsDir, `${id}.json`);
    }

    createSession(modelName, systemPrompt) {
        const now = new Date().toISOString();
        return {
            id: makeSessionId(),
            title: "New chat",
            model: modelName,
            systemPrompt,
            createdAt: now,
            updatedAt: now,
            messages: [],
            chatHistory: null
        };
    }

    async saveSession(doc) {
        await this.ensureDir();
        doc.updatedAt = new Date().toISOString();
        doc.title = summarizeTitle(doc.messages);
        const filePath = this.getFilePath(doc.id);
        await fs.writeFile(filePath, JSON.stringify(doc, null, 2), "utf8");
        return doc;
    }

    async loadSession(id) {
        const filePath = this.getFilePath(id);
        const raw = await fs.readFile(filePath, "utf8");
        return JSON.parse(raw);
    }

    async deleteSession(id) {
        const filePath = this.getFilePath(id);
        await fs.unlink(filePath);
    }

    async listSessions() {
        await this.ensureDir();
        const entries = await fs.readdir(this.chatsDir, { withFileTypes: true });
        const sessions = [];

        for (const entry of entries) {
            if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
            const id = entry.name.slice(0, -5);
            if (!SAFE_ID_RE.test(id)) continue;
            try {
                const raw = await fs.readFile(path.join(this.chatsDir, entry.name), "utf8");
                const doc = JSON.parse(raw);
                sessions.push({
                    id: doc.id || id,
                    title: doc.title || "New chat",
                    model: doc.model || "",
                    createdAt: doc.createdAt || doc.updatedAt,
                    updatedAt: doc.updatedAt || doc.createdAt,
                    messageCount: Array.isArray(doc.messages) ? doc.messages.length : 0
                });
            } catch {
                // Skip unreadable or partial JSON files
            }
        }

        sessions.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
        return sessions;
    }

    async getLatestSession() {
        const sessions = await this.listSessions();
        if (sessions.length === 0) return null;
        return this.loadSession(sessions[0].id);
    }

    async getRecentUserPrompts(limit = 100) {
        const sessions = await this.listSessions();
        const prompts = [];
        const seen = new Set();

        for (const summary of sessions.slice(0, 20)) {
            if (prompts.length >= limit) break;
            try {
                const doc = await this.loadSession(summary.id);
                const userMsgs = (doc.messages || [])
                    .filter((m) => m.role === "user" && typeof m.text === "string" && m.text.trim())
                    .reverse();
                for (const m of userMsgs) {
                    const clean = m.text.trim();
                    if (!seen.has(clean)) {
                        seen.add(clean);
                        prompts.push(clean);
                        if (prompts.length >= limit) break;
                    }
                }
            } catch {
                // Skip unreadable session files
            }
        }

        return prompts;
    }
}
