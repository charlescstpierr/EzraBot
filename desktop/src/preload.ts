import { contextBridge } from 'electron';

const VERSION_ARG = '--ezrabot-version=';

const version = process.argv.find(arg => arg.startsWith(VERSION_ARG))?.slice(VERSION_ARG.length) ?? 'inconnue';

contextBridge.exposeInMainWorld('ezrabotDesktop', Object.freeze({ version, platform: process.platform }));
