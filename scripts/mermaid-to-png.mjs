#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MERMAID_CLI_PACKAGE = process.env.MERMAID_CLI_PACKAGE || '@mermaid-js/mermaid-cli';
const CHROME_PATH =
	process.env.PUPPETEER_EXECUTABLE_PATH ||
	'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const DOCS_DIR = path.resolve('docs/zh');
const ASSETS_DIR = path.join(DOCS_DIR, 'assets');

const options = parseArgs(process.argv.slice(2));

main().catch((error) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
});

async function main() {
	if (!(await exists(CHROME_PATH))) {
		throw new Error(`Chrome not found at ${CHROME_PATH}`);
	}

	const markdownFiles = await resolveMarkdownFiles(options.files);
	if (!markdownFiles.length) {
		throw new Error('No Markdown files found.');
	}

	const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'build-harness-mermaid-'));
	const puppeteerConfigPath = path.join(tempDir, 'puppeteer-config.json');
	await fs.writeFile(
		puppeteerConfigPath,
		`${JSON.stringify({ executablePath: CHROME_PATH }, null, 2)}\n`,
		'utf8',
	);

	const summaries = [];
	try {
		for (const filePath of markdownFiles) {
			const summary = await processMarkdownFile(filePath, puppeteerConfigPath);
			if (summary.blocks > 0) summaries.push(summary);
		}
	} finally {
		await fs.rm(tempDir, { recursive: true, force: true });
	}

	const totalBlocks = summaries.reduce((sum, summary) => sum + summary.blocks, 0);
	const totalGenerated = summaries.reduce((sum, summary) => sum + summary.generated, 0);
	const totalFailed = summaries.reduce((sum, summary) => sum + summary.failed, 0);

	for (const summary of summaries) {
		console.log(
			`${path.relative(process.cwd(), summary.filePath)}: ${summary.generated}/${summary.blocks} PNG generated`,
		);
		if (summary.failed > 0) {
			for (const item of summary.items.filter((asset) => asset.status === 'failed')) {
				console.log(`  failed ${item.id}: ${item.error}`);
			}
		}
	}

	console.log(
		`Done. Generated ${totalGenerated}/${totalBlocks} Mermaid PNG files${totalFailed ? `, ${totalFailed} failed` : ''}.`,
	);
	if (totalFailed > 0) process.exit(1);
}

async function processMarkdownFile(filePath, puppeteerConfigPath) {
	const markdown = await fs.readFile(filePath, 'utf8');
	const blocks = extractMermaidBlocks(markdown);
	const slug = path.basename(filePath, path.extname(filePath));
	const assetDir = path.join(ASSETS_DIR, slug);
	const title = extractTitle(markdown) || slug;
	const items = [];

	let nextMarkdown = markdown;
	for (const block of [...blocks].reverse()) {
		const id = `mermaid-${String(block.index).padStart(2, '0')}`;
		const sourcePath = path.join(assetDir, `${id}.mmd`);
		const targetPath = path.join(assetDir, `${id}.png`);
		const markdownRef = path.posix.join('assets', slug, `${id}.png`);
		const item = {
			id,
			kind: 'mermaid',
			block: block.index,
			sourcePath: toPosixRelative(sourcePath),
			targetPath: toPosixRelative(targetPath),
			markdownRef,
			alt: `${title} Mermaid ${block.index}`,
			renderer: MERMAID_CLI_PACKAGE,
			status: 'planned',
		};

		if (options.dryRun) {
			item.status = 'planned';
			items.unshift(item);
			continue;
		}

		await fs.mkdir(assetDir, { recursive: true });
		await fs.writeFile(sourcePath, `${block.source.trim()}\n`, 'utf8');

		try {
			await renderMermaid(sourcePath, targetPath, puppeteerConfigPath);
			item.status = 'generated';
			nextMarkdown =
				nextMarkdown.slice(0, block.start) +
				`![${item.alt}](${markdownRef})` +
				nextMarkdown.slice(block.end);
		} catch (error) {
			item.status = 'failed';
			item.error = error instanceof Error ? error.message : String(error);
		}
		items.unshift(item);
	}

	if (!options.dryRun && nextMarkdown !== markdown) {
		await fs.writeFile(filePath, nextMarkdown, 'utf8');
	}
	const manifestAssets = mergeAssets(extractExistingMermaidRefs(nextMarkdown, slug, title), items);
	if (!options.dryRun && manifestAssets.length > 0) {
		const manifestPath = path.join(assetDir, 'mermaid-manifest.json');
		await fs.writeFile(
			manifestPath,
			`${JSON.stringify({ article: toPosixRelative(filePath), assets: manifestAssets }, null, 2)}\n`,
			'utf8',
		);
	}

	return {
		filePath,
		blocks: blocks.length,
		generated: items.filter((item) => item.status === 'generated').length,
		failed: items.filter((item) => item.status === 'failed').length,
		items,
	};
}

function extractMermaidBlocks(markdown) {
	const blocks = [];
	const pattern = /^```mermaid[^\n]*\n([\s\S]*?)\n```/gm;
	let match;
	let nextIndex = 1;
	while ((match = pattern.exec(markdown))) {
		const existingBefore = highestExistingMermaidIndex(markdown.slice(0, match.index));
		nextIndex = Math.max(nextIndex, existingBefore + 1);
		blocks.push({
			index: nextIndex,
			source: match[1],
			raw: match[0],
			start: match.index,
			end: pattern.lastIndex,
		});
		nextIndex += 1;
	}
	return blocks;
}

function highestExistingMermaidIndex(markdown) {
	let highest = 0;
	const pattern = /]\([^)]*\/mermaid-(\d+)\.png\)/g;
	let match;
	while ((match = pattern.exec(markdown))) {
		highest = Math.max(highest, Number.parseInt(match[1], 10));
	}
	return highest;
}

function extractExistingMermaidRefs(markdown, slug, title) {
	const refs = [];
	const seen = new Set();
	const escapedSlug = escapeRegExp(slug);
	const pattern = new RegExp(`!\\[([^\\]]*)\\]\\(assets/${escapedSlug}/mermaid-(\\d+)\\.png\\)`, 'g');
	let match;
	while ((match = pattern.exec(markdown))) {
		const index = Number.parseInt(match[2], 10);
		const id = `mermaid-${String(index).padStart(2, '0')}`;
		if (seen.has(id)) continue;
		seen.add(id);
		const sourcePath = path.join(ASSETS_DIR, slug, `${id}.mmd`);
		const targetPath = path.join(ASSETS_DIR, slug, `${id}.png`);
		refs.push({
			id,
			kind: 'mermaid',
			block: index,
			sourcePath: toPosixRelative(sourcePath),
			targetPath: toPosixRelative(targetPath),
			markdownRef: path.posix.join('assets', slug, `${id}.png`),
			alt: match[1] || `${title} Mermaid ${index}`,
			renderer: MERMAID_CLI_PACKAGE,
			status: 'generated',
		});
	}
	return refs.sort((a, b) => a.block - b.block);
}

function mergeAssets(existing, updates) {
	const byId = new Map(existing.map((asset) => [asset.id, asset]));
	for (const asset of updates) byId.set(asset.id, asset);
	return [...byId.values()].sort((a, b) => a.block - b.block);
}

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractTitle(markdown) {
	const frontmatterTitle = markdown.match(/^---\n[\s\S]*?\ntitle:\s*(.+?)\n[\s\S]*?\n---/m);
	if (frontmatterTitle) return frontmatterTitle[1].replace(/^['"]|['"]$/g, '').trim();
	const headingTitle = markdown.match(/^#\s+(.+)$/m);
	return headingTitle ? headingTitle[1].trim() : '';
}

async function renderMermaid(sourcePath, targetPath, puppeteerConfigPath) {
	await fs.mkdir(path.dirname(targetPath), { recursive: true });
	await run('npx', [
		'-y',
		MERMAID_CLI_PACKAGE,
		'-i',
		sourcePath,
		'-o',
		targetPath,
		'-e',
		'png',
		'-b',
		'white',
		'-s',
		'2',
		'-p',
		puppeteerConfigPath,
		'-q',
	]);
}

function run(command, args) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		let stdout = '';
		let stderr = '';

		child.stdout.on('data', (chunk) => {
			stdout += chunk;
		});
		child.stderr.on('data', (chunk) => {
			stderr += chunk;
		});
		child.on('error', reject);
		child.on('close', (code) => {
			if (code === 0) {
				resolve({ stdout, stderr });
				return;
			}
			reject(new Error(`${command} ${args.join(' ')} failed with ${code}\n${stdout}${stderr}`.trim()));
		});
	});
}

async function resolveMarkdownFiles(files) {
	if (files.length > 0) {
		return files.map((file) => path.resolve(file));
	}
	const entries = await fs.readdir(DOCS_DIR, { withFileTypes: true });
	return entries
		.filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
		.map((entry) => path.join(DOCS_DIR, entry.name))
		.sort();
}

function parseArgs(args) {
	const parsed = { dryRun: false, files: [] };
	for (const arg of args) {
		if (arg === '--dry-run') {
			parsed.dryRun = true;
		} else if (arg === '--help' || arg === '-h') {
			console.log('Usage: node scripts/mermaid-to-png.mjs [--dry-run] [docs/zh/article.md ...]');
			process.exit(0);
		} else {
			parsed.files.push(arg);
		}
	}
	return parsed;
}

async function exists(filePath) {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

function toPosixRelative(filePath) {
	return path.relative(process.cwd(), filePath).split(path.sep).join('/');
}
