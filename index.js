// Discord Bank-RP Bot
// Unterstützt: Multi-Konten, Firmenkonten, Kredite mit monatlichen Raten, PDF-Kontoauszug



const fs = require('fs');
const { Client, GatewayIntentBits, SlashCommandBuilder, REST, Routes } = require('discord.js');
const bcrypt = require('bcryptjs');
const cron = require('node-cron');
const { jsPDF } = require('jspdf');
require('dotenv').config();

// JSON-Dateien laden
function loadJSON(file){
    if(!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(file.includes('transactions') || file.includes('loans') ? [] : {}));
    return JSON.parse(fs.readFileSync(file,'utf8'));
}
function saveJSON(file,data){
    fs.writeFileSync(file, JSON.stringify(data,null,2));
}

// Daten
let users = loadJSON('users.json');
let accounts = loadJSON('accounts.json');
let transactions = loadJSON('transactions.json');
let loans = loadJSON('loans.json');

// Discord Bot
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

// Sessions: discordId -> { accountIds: [], currentAccountId }
let session = {};

// Helper: save all JSONs
function saveAll(){ saveJSON('users.json',users); saveJSON('accounts.json',accounts); saveJSON('transactions.json',transactions); saveJSON('loans.json',loans); }

// Slash Commands
const commands = [
    new SlashCommandBuilder().setName('login').setDescription('Login mit KontoNr und PIN')
        .addStringOption(o=>o.setName('kontonummer').setDescription('RP Kontonummer').setRequired(true))
        .addStringOption(o=>o.setName('pin').setDescription('Geheime PIN').setRequired(true)),
    new SlashCommandBuilder().setName('saldo').setDescription('Zeigt Kontostand'),
    new SlashCommandBuilder().setName('einzahlen').setDescription('Einzahlen').addIntegerOption(o=>o.setName('betrag').setDescription('EUR').setRequired(true)),
    new SlashCommandBuilder().setName('abheben').setDescription('Abheben').addIntegerOption(o=>o.setName('betrag').setDescription('EUR').setRequired(true)),
    new SlashCommandBuilder().setName('überweisen').setDescription('Überweisen')
        .addStringOption(o=>o.setName('zielkonto').setDescription('Zielkonto').setRequired(true))
        .addIntegerOption(o=>o.setName('betrag').setDescription('EUR').setRequired(true)),
    new SlashCommandBuilder().setName('konto-erstellen').setDescription('Staff: Konto erstellen')
        .addUserOption(o=>o.setName('owner').setDescription('Discord User').setRequired(true))
        .addStringOption(o=>o.setName('kontonummer').setDescription('Kontonummer').setRequired(true))
        .addStringOption(o=>o.setName('pin').setDescription('PIN').setRequired(true))
        .addStringOption(o=>o.setName('type').setDescription('personal/firma').setRequired(true)),
    new SlashCommandBuilder().setName('konto-löschen').setDescription('Staff: Konto löschen').addStringOption(o=>o.setName('kontonummer').setDescription('Kontonummer').setRequired(true)),
    new SlashCommandBuilder().setName('kredit').setDescription('Kredit vergeben')
        .addStringOption(o=>o.setName('konto').setDescription('Kontonummer').setRequired(true))
        .addIntegerOption(o=>o.setName('summe').setDescription('EUR').setRequired(true))
        .addIntegerOption(o=>o.setName('zins').setDescription('%').setRequired(true)),
    new SlashCommandBuilder().setName('kontoauszug').setDescription('PDF Kontoauszug'),
    new SlashCommandBuilder().setName('transaktionen').setDescription('Zeigt Transaktionshistorie')
];

const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
(async()=>{ try{ await rest.put(Routes.applicationCommands('BOTID_HERE'), { body: commands }); console.log('Slash Commands registriert');}catch(e){console.error(e);} })();

// Command Handling
client.on('interactionCreate', async i => {
    if(!i.isChatInputCommand()) return;
    const cmd = i.commandName;
    const discordId = i.user.id;

    if(cmd==='login'){
        const accNum = i.options.getString('kontonummer');
        const pin = i.options.getString('pin');
        const acc = Object.values(accounts).find(a=>a.accountNumber===accNum);
        if(!acc || !acc.active) return i.reply('❌ Konto nicht gefunden');
        if(!await bcrypt.compare(pin,acc.pinHash)) return i.reply('❌ Falsche PIN');
        session[discordId] = session[discordId]||{accountIds:[],currentAccountId:null};
        if(!session[discordId].accountIds.includes(acc.accountNumber)) session[discordId].accountIds.push(acc.accountNumber);
        session[discordId].currentAccountId = acc.accountNumber;
        return i.reply(`✅ Eingeloggt auf Konto ${acc.accountNumber}`);
    }

    const sess = session[discordId];
    if(!sess || !sess.currentAccountId) return i.reply('❌ Nicht eingeloggt');
    const curAcc = accounts[sess.currentAccountId];

    if(cmd==='saldo') return i.reply(`💰 Kontostand: ${curAcc.balance} EUR`);

    if(cmd==='einzahlen'){
        const amt=i.options.getInteger('betrag');
        curAcc.balance+=amt; transactions.push({from:null,to:curAcc.accountNumber,amount:amt,type:'deposit',timestamp:new Date().toISOString()}); saveAll();
        return i.reply(`➕ Eingezahlt: ${amt} EUR`);
    }

    if(cmd==='abheben'){
        const amt=i.options.getInteger('betrag');
        if(curAcc.balance<amt) return i.reply('❌ Ungenügendes Guthaben');
        curAcc.balance-=amt; transactions.push({from:curAcc.accountNumber,to:null,amount:amt,type:'withdrawal',timestamp:new Date().toISOString()}); saveAll();
        return i.reply(`➖ Abgehoben: ${amt} EUR`);
    }

    if(cmd==='überweisen'){
        const targetNum=i.options.getString('zielkonto'); const amt=i.options.getInteger('betrag');
        const target=Object.values(accounts).find(a=>a.accountNumber===targetNum);
        if(!target) return i.reply('❌ Zielkonto nicht gefunden');
        if(curAcc.balance<amt) return i.reply('❌ Nicht genug Guthaben');
        curAcc.balance-=amt; target.balance+=amt;
        transactions.push({from:curAcc.accountNumber,to:targetNum,amount:amt,type:'transfer',timestamp:new Date().toISOString()}); saveAll();
        return i.reply(`📤 Überwiesen: ${amt} EUR an ${targetNum}`);
    }

    // Mitarbeiter-Funktionen
    const role = users[discordId]?.role;
    if(cmd==='konto-erstellen'){
        if(role!=='staff' && role!=='admin') return i.reply('❌ Keine Berechtigung');
        const owner=i.options.getUser('owner'); const accNum=i.options.getString('kontonummer'); const pin=i.options.getString('pin'); const type=i.options.getString('type');
        const pinHash=await bcrypt.hash(pin,10);
        accounts[accNum]={owner:owner.id,pinHash,balance:0,active:true,accountNumber:accNum,type};
        users[owner.id]=users[owner.id]||{role:'customer',accounts:[]}; users[owner.id].accounts.push(accNum); saveAll();
        return i.reply(`✅ Konto ${accNum} erstellt (${type})`);
    }

    if(cmd==='konto-löschen'){
        if(role!=='staff' && role!=='admin') return i.reply('❌ Keine Berechtigung');
        const accNum=i.options.getString('kontonummer');
        if(!accounts[accNum]) return i.reply('❌ Konto existiert nicht');
        accounts[accNum].active=false; saveAll(); return i.reply(`🗑️ Konto ${accNum} deaktiviert`);
    }

    if(cmd==='kredit'){
        if(role!=='staff' && role!=='admin') return i.reply('❌ Keine Berechtigung');
        const accNum=i.options.getString('konto'); const sum=i.options.getInteger('summe'); const zins=i.options.getInteger('zins');
        if(!accounts[accNum]) return i.reply('❌ Konto nicht gefunden');
        loans.push({accountId:accNum,principal:sum,balance:sum,interestRateAnnual:zins,monthlyRate:Math.round(sum/12),status:'active'}); accounts[accNum].balance+=sum;
        transactions.push({from:null,to:accNum,amount:sum,type:'loan',timestamp:new Date().toISOString()}); saveAll();
        return i.reply(`💳 Kredit ${sum} EUR zu ${zins}% vergeben`);
    }

    if(cmd==='transaktionen'){
        const tx=transactions.filter(t=>t.from===curAcc.accountNumber||t.to===curAcc.accountNumber);
        let out=tx.map(t=>`• ${t.type} ${t.amount} EUR`).join('\n'); if(!out) out='Keine Transaktionen'; return i.reply(`📜 Transaktionen:\n${out}`);
    }

    if(cmd==='kontoauszug'){
        const doc=new jsPDF();
        const tx=transactions.filter(t=>t.from===curAcc.accountNumber||t.to===curAcc.accountNumber);
        let y=10; doc.text(`Kontoauszug ${curAcc.accountNumber}`,10,y); y+=10;
        tx.forEach(t=>{doc.text(`${t.timestamp}: ${t.type} ${t.amount} EUR`,10,y); y+=10;});
        const fileName=`auszug_${curAcc.accountNumber}.pdf`;
        doc.save(fileName); i.reply({content:'📄 Kontoauszug erstellt',files:[fileName]});
    }
});

// Kredit-Raten monatlich abbuchen
cron.schedule('0 0 1 * *',()=>{
    loans.forEach(loan=>{
        if(loan.status!=='active') return;
        const acc=accounts[loan.accountId];
        if(acc.balance>=loan.monthlyRate){
            acc.balance-=loan.monthlyRate;
            loan.balance-=loan.monthlyRate;
            transactions.push({from:loan.accountId,to:null,amount:loan.monthlyRate,type:'loan_rate',timestamp:new Date().toISOString()});
        }
    }); saveAll(); console.log('Kredit-Raten verarbeitet');
});

client.login(process.env.DISCORD_TOKEN);
console.log('Bank-RP Bot (JSON) gestartet');
