#!/usr/bin/env node

const fs = require("fs");
const path = require("path");

function parseArgs(argv) {
  const args = {
    root: process.cwd(),
    dryRun: false,
  };

  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--dry-run") {
      args.dryRun = true;
      continue;
    }

    if (token === "--root") {
      const value = argv[i + 1];
      if (!value) {
        throw new Error("Missing value for --root");
      }
      args.root = path.resolve(value);
      i += 1;
      continue;
    }
  }

  return args;
}

function walkFiles(dir, matcher, acc = []) {
  if (!fs.existsSync(dir)) {
    return acc;
  }

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, matcher, acc);
    } else if (matcher(fullPath, entry.name)) {
      acc.push(fullPath);
    }
  }

  return acc;
}

function extractAudioNamesFromVehiclesMeta(content) {
  const names = new Set();
  const regex = /<audioNameHash>\s*([^<\s]+)\s*<\/audioNameHash>/gi;

  let match = regex.exec(content);
  while (match) {
    names.add(match[1].trim().toLowerCase());
    match = regex.exec(content);
  }

  return names;
}

function detectAudioPrefixFromConfigFile(fileName) {
  const match = fileName.match(/^(.+?)_(game|sounds|amp)\.dat(?:151|54|10)(?:\.nametable)?(?:\.rel)?$/i);
  if (!match) {
    return null;
  }

  return match[1].toLowerCase();
}

function listAudioPrefixesInSfx(sfxDir) {
  const prefixes = new Set();
  if (!fs.existsSync(sfxDir)) {
    return prefixes;
  }

  for (const entry of fs.readdirSync(sfxDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }

    const m = entry.name.match(/^dlc_(.+)$/i);
    if (m) {
      prefixes.add(m[1].toLowerCase());
    }
  }

  return prefixes;
}

function ensureUnixSlashes(p) {
  return p.replace(/\\/g, "/");
}

function collapseBlankLines(lines, maxSequential = 2) {
  const out = [];
  let blanks = 0;

  for (const line of lines) {
    if (line.trim() === "") {
      blanks += 1;
      if (blanks <= maxSequential) {
        out.push("");
      }
      continue;
    }

    blanks = 0;
    out.push(line);
  }

  return out;
}

function writeAudioHashList(rootDir, hashes) {
  const outPath = path.join(rootDir, "audioNameHash-list.txt");
  const lines = Array.from(hashes).sort((a, b) => a.localeCompare(b));
  const content = `${lines.join("\n")}\n`;
  fs.writeFileSync(outPath, content, "utf8");
}

function updateFxManifest(manifestPath, usedAudioNames, availableConfigs, availableSfxDirs, dryRun) {
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`fxmanifest.lua not found: ${manifestPath}`);
  }

  const text = fs.readFileSync(manifestPath, "utf8");
  const lines = text.split(/\r?\n/);

  const linesWithoutAudio = lines.filter(
    (line) => !/^\s*data_file\s+"AUDIO_(GAMEDATA|SOUNDDATA|SYNTHDATA|WAVEPACK)"\s+".*"\s*$/i.test(line)
  );

  const insertAfter = linesWithoutAudio.findIndex((line) =>
    /^\s*data_file\s+"VEHICLE_LAYOUTS_FILE"\s+"data\/\*\*\/vehiclelayouts\.meta"\s*$/i.test(line)
  );

  if (insertAfter === -1) {
    throw new Error('Could not find VEHICLE_LAYOUTS_FILE line in fxmanifest.lua');
  }

  const used = Array.from(usedAudioNames).sort((a, b) => a.localeCompare(b));
  const audioLines = [""];

  for (const name of used) {
    const hasGame = availableConfigs.has(`${name}_game`);
    const hasSounds = availableConfigs.has(`${name}_sounds`);
    const hasAmp = availableConfigs.has(`${name}_amp`);
    const hasWavePack = availableSfxDirs.has(name);

    if (hasGame) {
      audioLines.push(`data_file "AUDIO_GAMEDATA" "audioconfig/${name}_game.dat"`);
    }
    if (hasSounds) {
      audioLines.push(`data_file "AUDIO_SOUNDDATA" "audioconfig/${name}_sounds.dat"`);
    }
    if (hasAmp) {
      audioLines.push(`data_file "AUDIO_SYNTHDATA" "audioconfig/${name}_amp.dat"`);
    }
    if (hasWavePack) {
      audioLines.push(`data_file "AUDIO_WAVEPACK" "sfx/dlc_${name}"`);
    }

    if (hasGame || hasSounds || hasAmp || hasWavePack) {
      audioLines.push("");
    }
  }

  if (audioLines.length > 0 && audioLines[audioLines.length - 1] === "") {
    audioLines.pop();
  }

  const newLines = collapseBlankLines([
    ...linesWithoutAudio.slice(0, insertAfter + 1),
    ...audioLines,
    ...linesWithoutAudio.slice(insertAfter + 1),
  ]);

  const newText = `${newLines.join("\n")}\n`;
  if (!dryRun) {
    fs.writeFileSync(manifestPath, newText, "utf8");
  }

  return used.length;
}

function main() {
  const { root, dryRun } = parseArgs(process.argv);

  const dataDir = path.join(root, "data");
  const audioConfigDir = path.join(root, "audioconfig");
  const sfxDir = path.join(root, "sfx");
  const manifestPath = path.join(root, "fxmanifest.lua");

  const vehiclesMetaFiles = walkFiles(dataDir, (_, name) => name.toLowerCase() === "vehicles.meta");
  if (vehiclesMetaFiles.length === 0) {
    throw new Error(`No vehicles.meta files found under ${dataDir}`);
  }

  const usedAudioNames = new Set();
  for (const vehiclesMetaPath of vehiclesMetaFiles) {
    const content = fs.readFileSync(vehiclesMetaPath, "utf8");
    for (const name of extractAudioNamesFromVehiclesMeta(content)) {
      usedAudioNames.add(name);
    }
  }

  writeAudioHashList(root, usedAudioNames);

  const removedAudioConfigFiles = [];
  const keptAudioConfigFiles = [];
  const availableConfigKeys = new Set();

  if (fs.existsSync(audioConfigDir)) {
    for (const entry of fs.readdirSync(audioConfigDir, { withFileTypes: true })) {
      if (!entry.isFile()) {
        continue;
      }

      const prefix = detectAudioPrefixFromConfigFile(entry.name);
      if (!prefix) {
        keptAudioConfigFiles.push(entry.name);
        continue;
      }

      const fullPath = path.join(audioConfigDir, entry.name);
      const shouldKeep = usedAudioNames.has(prefix);
      const typeMatch = entry.name.match(/^(.+?)_(game|sounds|amp)\.dat(?:151|54|10)(?:\.nametable)?(?:\.rel)?$/i);
      if (shouldKeep && typeMatch) {
        availableConfigKeys.add(`${prefix}_${typeMatch[2].toLowerCase()}`);
      }

      if (!shouldKeep) {
        removedAudioConfigFiles.push(entry.name);
        if (!dryRun) {
          fs.rmSync(fullPath, { force: true });
        }
      } else {
        keptAudioConfigFiles.push(entry.name);
      }
    }
  }

  const removedSfxDirs = [];
  const availableSfxDirs = listAudioPrefixesInSfx(sfxDir);

  if (fs.existsSync(sfxDir)) {
    for (const entry of fs.readdirSync(sfxDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }

      const m = entry.name.match(/^dlc_(.+)$/i);
      if (!m) {
        continue;
      }

      const prefix = m[1].toLowerCase();
      if (!usedAudioNames.has(prefix)) {
        removedSfxDirs.push(entry.name);
        availableSfxDirs.delete(prefix);
        if (!dryRun) {
          fs.rmSync(path.join(sfxDir, entry.name), { recursive: true, force: true });
        }
      }
    }
  }

  const totalManifestEntries = updateFxManifest(
    manifestPath,
    usedAudioNames,
    availableConfigKeys,
    availableSfxDirs,
    dryRun
  );

  console.log(`Mode: ${dryRun ? "DRY-RUN" : "APPLY"}`);
  console.log(`vehicles.meta files: ${vehiclesMetaFiles.length}`);
  console.log(`audioNameHash values found: ${usedAudioNames.size}`);
  console.log(`Audio hash list written to: ${ensureUnixSlashes(path.relative(root, path.join(root, "audioNameHash-list.txt")))}`);
  console.log(`Removed audioconfig files: ${removedAudioConfigFiles.length}`);
  console.log(`Removed sfx folders: ${removedSfxDirs.length}`);
  console.log(`fxmanifest audio entries updated for ${totalManifestEntries} audio names`);
}

main();
