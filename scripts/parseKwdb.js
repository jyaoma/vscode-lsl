/* eslint-disable @typescript-eslint/no-var-requires */
const fs = require('fs');
const path = require('path');
const { XMLParser } = require('fast-xml-parser');
const { parse, stringify } = require('yaml');

const kwdbPath = path.join(__dirname, '..', 'kwdb.xml');
const lslYamlPath = path.join(__dirname, '..', 'lsl_definitions.yaml');
const osslYamlPath = path.join(__dirname, '..', 'ossl_definitions.yaml');
const threatLevelsPath = path.join(__dirname, '..', 'osslThreatLevels.json');

console.log('Reading kwdb.xml and lsl_definitions.yaml...');
const kwdbContent = fs.readFileSync(kwdbPath, 'utf8');
const baseYaml = parse(fs.readFileSync(lslYamlPath, 'utf8'));

// Build a lowercase-keyed threat-level lookup from osslThreatLevels.json
// The JSON groups PascalCase names under each level, e.g. { "High": ["OsNpcCreate", ...] }
const threatLevelMap = {}; // lowercase name -> level string
const rawThreatLevels = JSON.parse(fs.readFileSync(threatLevelsPath, 'utf8'));
for (const [level, names] of Object.entries(rawThreatLevels)) {
  for (const name of names) {
    threatLevelMap[name.toLowerCase()] = level;
  }
}

// Configure XML parser
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  isArray: (name) => ['constant', 'function', 'param', 'event', 'keyword', 'type'].includes(name),
  trimValues: true,
  commentPropName: '#comment'
});

const parsedXml = parser.parse(kwdbContent);
const keywordsRoot = parsedXml.keywords;

if (!keywordsRoot) {
  throw new Error('Failed to parse <keywords> root element from kwdb.xml');
}

const osslData = {
  ...baseYaml,
  constants: { ...baseYaml.constants },
  events: { ...baseYaml.events },
  functions: { ...baseYaml.functions },
  types: { ...baseYaml.types },
  controls: { ...baseYaml.controls }
};

function matchesGrid(gridAttr, targetGrid = 'os') {
  if (!gridAttr) return true; // unspecified means all grids
  const grids = String(gridAttr).trim().split(/\s+/);
  return grids.includes(targetGrid);
}

function extractDescription(descNode) {
  if (!descNode) return '';
  if (typeof descNode === 'string') return descNode.trim();
  if (Array.isArray(descNode)) {
    const en = descNode.find(d => d['@_lang'] === 'en') || descNode[0];
    return typeof en === 'object' ? (en['#text'] || '').trim() : String(en).trim();
  }
  if (typeof descNode === 'object') {
    return (descNode['#text'] || '').trim();
  }
  return '';
}

// 1. Process Constants
const constants = keywordsRoot.constant || []; // Gets all XML nodes with array
let constCount = 0;

for (const c of constants) {
  const name = c['@_name'];
  const grid = c['@_grid'] || '';
  if (!name || !matchesGrid(grid, 'os')) continue;

  // Keep richer Second Life documentation if already defined
  if (osslData.constants[name]) continue;

  const type = c['@_type'] || 'integer';
  let value = c['@_value'] !== undefined ? c['@_value'] : '0';
  if (typeof value === 'string' && /^-?\d+$/.test(value)) {
    value = parseInt(value, 10);
  }

  const tooltip = extractDescription(c.description) || '';
  const isDeprecated = c['@_status'] === 'deprecated';

  osslData.constants[name] = {
    'member-of': ['OpenSim'],
    tooltip,
    type,
    value,
    ...(isDeprecated ? { deprecated: true } : {})
  };
  constCount++;
}

console.log(`Parsed ${constCount} new OpenSim constants using fast-xml-parser.`);

// 2. Process Functions
const functions = keywordsRoot.function || [];
let funcCount = 0;
const overloads = {};

for (const fn of functions) {
  const name = fn['@_name'];
  const grid = fn['@_grid'] || '';
  if (!name || !matchesGrid(grid, 'os')) continue;

  const returnType = fn['@_type'] || 'void';
  const delay = fn['@_delay'] !== undefined ? parseFloat(fn['@_delay']) : 0.0;
  const energy = fn['@_energy'] !== undefined ? parseFloat(fn['@_energy']) : 10.0;
  const status = fn['@_status'] || 'normal';

  // Handle params
  const rawParams = fn.param ? (Array.isArray(fn.param) ? fn.param : [fn.param]) : [];
  const args = [];
  for (const p of rawParams) {
    const pName = p['@_name'];
    const pType = p['@_type'];
    if (pName && pType) {
      args.push({
        [pName]: {
          tooltip: '',
          type: pType
        }
      });
    }
  }

  const tooltip = extractDescription(fn.description);
  const paramSig = args.map(a => {
    const k = Object.keys(a)[0];
    return `${a[k].type} ${k}`;
  }).join(', ');
  const signature = `${returnType} ${name}(${paramSig})`;

  if (!overloads[name]) {
    overloads[name] = [];
  }
  overloads[name].push({
    args,
    signature,
    returnType,
    delay: isNaN(delay) ? 0.0 : delay,
    energy: isNaN(energy) ? 10.0 : energy,
    status,
    tooltip
  });
}

for (const [name, list] of Object.entries(overloads)) {
  if (osslData.functions[name]) continue;

  const longest = [...list].sort((a, b) => b.args.length - a.args.length)[0];

  let combinedTooltip = '';
  if (list.length > 1) {
    combinedTooltip = 'Overloads:\n' + list.map(item => `* \`${item.signature}\``).join('\n');
    const desc = list.map(item => item.tooltip).find(t => t.length > 0);
    if (desc) {
      combinedTooltip += '\n\n' + desc;
    }
  } else {
    combinedTooltip = longest.tooltip || '';
  }

  // Prepend threat level if known
  const threatLevel = threatLevelMap[name.toLowerCase()];
  if (threatLevel) {
    const threatLine = `**Threat Level:** ${threatLevel}`;
    combinedTooltip = combinedTooltip
      ? `${threatLine}\n\n${combinedTooltip}`
      : threatLine;
  }

  osslData.functions[name] = {
    arguments: longest.args,
    energy: longest.energy,
    'func-id': 0,
    return: longest.returnType,
    sleep: longest.delay,
    tooltip: combinedTooltip,
    categories: ['opensim'],
    ...(longest.status === 'deprecated' ? { deprecated: true } : {}),
    ...(longest.status === 'godmode' ? { 'god-mode': true } : {})
  };
  funcCount++;
}

console.log(`Parsed ${funcCount} new OpenSim functions using fast-xml-parser.`);

// Write out the new definitions
console.log(`Writing ${osslYamlPath}...`);
fs.writeFileSync(osslYamlPath, stringify(osslData, { indent: 2 }), 'utf8');
console.log('Successfully generated ossl_definitions.yaml!');
