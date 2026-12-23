import type { Protocol } from "./types.js";

export interface HostPreset {
  id: string;
  name: string;
  /** Ways in, best first. Setup tries them in order until one answers. */
  tries: Array<{ protocol: Protocol; port: number }>;
  /** Where the person finds the server name, username and password. */
  where: string;
  /** What the server field usually looks like. */
  hostHint: string;
  userHint: string;
}

const FTPS = { protocol: "ftps", port: 21 } as const;
const SSH = { protocol: "sftp", port: 22 } as const;

/** Hosts people ask about most. The settings are only a starting point: setup tries them for real. */
export const HOST_PRESETS: HostPreset[] = [
  {
    id: "hostinger",
    name: "Hostinger",
    tries: [FTPS, { protocol: "sftp", port: 65002 }],
    where: "In hPanel open your website's dashboard, then Files, FTP Accounts. It shows the FTP hostname and username, and lets you set a new FTP password.",
    hostHint: "ftp.example.com or the IP address",
    userHint: "u123456789",
  },
  {
    id: "bluehost",
    name: "Bluehost",
    tries: [FTPS, SSH],
    where: "In your hosting panel look for FTP Accounts (under cPanel, Files). Use the account's username and password.",
    hostHint: "ftp.example.com",
    userHint: "name@example.com",
  },
  {
    id: "godaddy",
    name: "GoDaddy",
    tries: [FTPS, SSH],
    where: "In your hosting dashboard open cPanel, then Files, FTP Accounts. Your cPanel username and password work too.",
    hostHint: "example.com or the IP address",
    userHint: "your cPanel username",
  },
  {
    id: "hostgator",
    name: "HostGator",
    tries: [FTPS, SSH, { protocol: "sftp", port: 2222 }],
    where: "In cPanel open Files, FTP Accounts. Your cPanel username and password work too.",
    hostHint: "ftp.example.com",
    userHint: "your cPanel username",
  },
  {
    id: "namecheap",
    name: "Namecheap",
    tries: [FTPS, { protocol: "sftp", port: 21098 }],
    where: "In cPanel open Files, FTP Accounts. Your cPanel username and password work too.",
    hostHint: "ftp.example.com",
    userHint: "your cPanel username",
  },
  {
    id: "siteground",
    name: "SiteGround",
    tries: [FTPS, { protocol: "sftp", port: 18765 }],
    where: "In Site Tools open Site, FTP Accounts, and create or pick an account.",
    hostHint: "ftp.example.com",
    userHint: "name@example.com",
  },
  {
    id: "dreamhost",
    name: "DreamHost",
    tries: [SSH, FTPS],
    where: "In the DreamHost panel open FTP Users (or Manage Websites). It shows the server and username.",
    hostHint: "example.com",
    userHint: "dh_abc123",
  },
  {
    id: "ionos",
    name: "IONOS",
    tries: [SSH, FTPS],
    where: "In your IONOS account open Hosting, then SFTP & SSH. It shows the server and username.",
    hostHint: "home123456789.1and1-data.host",
    userHint: "u12345678",
  },
  {
    id: "cpanel",
    name: "Another host with cPanel",
    tries: [FTPS, SSH],
    where: "In cPanel open Files, FTP Accounts. Your cPanel username and password work too.",
    hostHint: "ftp.example.com",
    userHint: "your cPanel username",
  },
  {
    id: "vps",
    name: "My own server (VPS)",
    tries: [SSH],
    where: "Use the same address and username you use with ssh. With an SSH key, leave the password empty.",
    hostHint: "example.com or the IP address",
    userHint: "deploy",
  },
  {
    id: "other",
    name: "Something else, or not sure",
    tries: [FTPS, SSH],
    where: "Look for FTP, SFTP or File access in your host's control panel, or in the welcome email from when you signed up.",
    hostHint: "ftp.example.com",
    userHint: "your FTP username",
  },
];

export const hostPreset = (id: string | undefined): HostPreset | undefined => HOST_PRESETS.find((h) => h.id === id);
