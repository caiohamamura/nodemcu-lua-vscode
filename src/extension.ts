import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as childProcess from 'child_process';
import axios from 'axios';
import AdmZip from 'adm-zip';
import * as tar from 'tar';
import { createWriteStream } from 'fs';
import { pipeline } from 'stream/promises';
import simpleGit, { SimpleGit, SimpleGitBase } from 'simple-git';

const EXTENSION_DIR_NAME = '.nodemcu-setup';

function getExtensionStoragePath(context: vscode.ExtensionContext) {
    return path.join(context.globalStorageUri.fsPath, EXTENSION_DIR_NAME);
}

function getToolsPath(context: vscode.ExtensionContext) {
    const extensionStoragePath = path.join(context.globalStorageUri.fsPath, EXTENSION_DIR_NAME);
    return path.join(extensionStoragePath, 'nodemcu-firmware');
}

function getFirmwarePath(context: vscode.ExtensionContext) {
    return path.join(getExtensionStoragePath(context), 'nodemcu-firmware');
}

function getMakePath(context: vscode.ExtensionContext) {
    return path.join(getToolsPath(context), 'make');
}

interface TemplateFile {
    source: string;
    target: string;
    description: string;
}

const PROJECT_TEMPLATES: TemplateFile[] = [
    {
        source: 'templates/user_config.h',
        target: 'modules/user_config.h',
        description: 'Modules and firmware configuration'
    },
    {
        source: 'templates/user_modules.h',
        target: 'modules/user_modules.h',
        description: 'User modules configuration'
    },
    {
        source: 'templates/init/init.lua',
        target: 'init/init.lua',
        description: 'Loader for the compiled main.lc'
    },
    {
        source: 'templates/main.lua',
        target: 'main.lua',
        description: 'Main initialization script'
    }
];

interface PlatformInfo {
    makeUrl: string;
    makeBinaryName: string;
    extractMethod: 'zip' | 'tar';
    needsCompilation: boolean;
}

export function activate(context: vscode.ExtensionContext) {
    const extensionStoragePath = getExtensionStoragePath(context);

    // Create extension storage directory
    if (!fs.existsSync(extensionStoragePath)) {
        fs.mkdirSync(extensionStoragePath, { recursive: true });
    }

    // Register setup command
    let setupDisposable = vscode.commands.registerCommand('nodemcu-lua.setup', async () => {
        try {
            await setupEnvironment(context);
        } catch (error) {
            vscode.window.showErrorMessage(`NodeMCU setup failed: ${error}`);
        }
    });
    context.subscriptions.push(setupDisposable);

    // Register flash command
    let flashDisposable = vscode.commands.registerCommand('nodemcu-lua.flash', async () => {
        try {
            await flashFirmware(context);
        } catch (error) {
            vscode.window.showErrorMessage(`NodeMCU flash failed: ${error}`);
        }
    });
    context.subscriptions.push(flashDisposable);

    let initDisposable = vscode.commands.registerCommand('nodemcu-lua.initProject', async () => {
        try {
            await initializeProject(context);
        } catch (error) {
            vscode.window.showErrorMessage(`Project initialization failed: ${error}`);
        }
    });
    context.subscriptions.push(initDisposable);

    // Register upload command
    let uploadDisposable = vscode.commands.registerCommand('nodemcu-lua.upload', async () => {
        try {
            await compileUpload(context);
        } catch (error) {
            vscode.window.showErrorMessage(`Firmware upload failed: ${error}`);
        }
    });
    context.subscriptions.push(uploadDisposable);

    // Register monitor command
    let monitorDisposable = vscode.commands.registerCommand('nodemcu-lua.monitor', async () => {
        try {
            await openMonitor(context);
        } catch (error) {
            vscode.window.showErrorMessage(`Open monitor failed: ${error}`);
        }
    });
    context.subscriptions.push(monitorDisposable);

    // Register clean command
    let cleanDisposable = vscode.commands.registerCommand('nodemcu-lua.clean', async () => {
        try {
            await cleanEnvironment(context);
            vscode.window.showInformationMessage('NodeMCU environment cleaned successfully');
        } catch (error) {
            vscode.window.showErrorMessage(`Clean failed: ${error}`);
        }
    });

    context.subscriptions.push(cleanDisposable);
}
let makePath: string = '';

async function findPython(): Promise<string | null> {
    return new Promise((resolve) => {
        childProcess.exec('which python', (error, stdout) => {
            if (error) {
                resolve(null);
            } else {
                resolve(stdout.trim());
            }
        });
    });
}

async function setupEnvironment(context: vscode.ExtensionContext): Promise<void> {
    // Check python
    const pythonPath = await findPython();
    if (!pythonPath) {
        vscode.window.showErrorMessage('Python is not installed or not found in PATH. Please install Python and try again.');
        return;
    }

    const firmwarePath = getFirmwarePath(context);
    const toolsPath = getToolsPath(context);

    await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: "Setting up NodeMCU Environment",
        cancellable: true
    }, async (progress, token) => {
        token.onCancellationRequested(() => {
            vscode.window.showInformationMessage('NodeMCU setup cancelled');
        });

        // Step 1: Download and setup GNU Make
        progress.report({ message: 'Downloading and building GNU Make...', increment: 0 });
        makePath = await downloadAndSetupMake(toolsPath);

        if (token.isCancellationRequested) { return; }

        // Step 2: Download NodeMCU firmware release
        progress.report({ message: 'Downloading NodeMCU firmware release...', increment: 25 });
        await downloadNodeMCUFirmware(firmwarePath);

        if (token.isCancellationRequested) { return; }

        // Step 5: Run make
        progress.report({ message: 'Building firmware with make...', increment: 75 });
        await runMake(firmwarePath, context, ['all']);

        progress.report({ message: 'Installing nodemcu-upload using pip...', increment: 90 });
        await runCommand(getExtensionStoragePath(context), 'pip', ['install', 'nodemcu-uploader'], null);


        progress.report({ message: 'Setup completed successfully!', increment: 100 });
    });

    vscode.window.showInformationMessage('NodeMCU environment setup completed!');
}


async function cleanEnvironment(context: vscode.ExtensionContext): Promise<void> {
    const extensionStoragePath = path.join(context.globalStorageUri.fsPath, EXTENSION_DIR_NAME);

    if (fs.existsSync(extensionStoragePath)) {
        fs.rmSync(extensionStoragePath, { recursive: true, force: true });
    }

    // Recreate empty directory
    fs.mkdirSync(extensionStoragePath, { recursive: true });
}



async function downloadAndSetupMake(toolsPath: string): Promise<string> {
    if (!fs.existsSync(toolsPath)) {
        fs.mkdirSync(toolsPath, { recursive: true });
    }

    const platformInfo = getPlatformMakeInfo();
    const makeDir = path.join(toolsPath, 'make');

    let makeBinaryPath: string | null = await findMakeBinary(makeDir, platformInfo.makeBinaryName);
    if (makeBinaryPath) {
        return makeBinaryPath;
    }


    const makeArchivePath = path.join(toolsPath, `make.${platformInfo.extractMethod === 'zip' ? 'zip' : 'tar.gz'}`);

    // Download make with progress
    await downloadFile(platformInfo.makeUrl, makeArchivePath, 'GNU Make');

    if (!fs.existsSync(makeDir + '/')) {
        fs.mkdirSync(makeDir + '/', { recursive: true });
    }

    // Extract make
    if (platformInfo.extractMethod === 'zip') {
        const zip = new AdmZip(makeArchivePath);
        zip.extractAllTo(makeDir, true);
    } else {
        await tar.extract({
            file: makeArchivePath,
            cwd: makeDir
        });
    }

    // Clean up archive
    fs.unlinkSync(makeArchivePath);

    if (platformInfo.needsCompilation) {
        // Compile make from source for Unix systems
        makeBinaryPath = await compileMakeFromSource(makeDir);
    } else {
        // Find pre-compiled make binary (Windows)
        makeBinaryPath = await findMakeBinary(makeDir, platformInfo.makeBinaryName);
        if (!makeBinaryPath) {
            throw new Error('Could not find make binary after extraction');
        }
    }

    // Make binary executable (Unix-like systems)
    if (process.platform !== 'win32') {
        fs.chmodSync(makeBinaryPath, 0o755);
    }

    return makeBinaryPath;
}

async function compileMakeFromSource(makeDir: string): Promise<string> {
    const outputChannel = vscode.window.createOutputChannel('GNU Make Compilation');
    outputChannel.show();
    outputChannel.appendLine('Compiling GNU Make from source...');

    // Find the extracted source directory
    const sourceDir = findMakeSourceDirectory(makeDir);
    if (!sourceDir) {
        throw new Error('Could not find GNU Make source directory');
    }

    outputChannel.appendLine(`Source directory: ${sourceDir}`);

    try {
        // Run configure script
        outputChannel.appendLine('Running configure script...');
        await runCommand(sourceDir, './configure', ['--prefix=' + path.dirname(sourceDir)], outputChannel);

        // Build make
        outputChannel.appendLine('Building GNU Make...');
        await runCommand(sourceDir, './build.sh', [], outputChannel);

        // Alternatively, if build.sh doesn't exist, use make
        if (!fs.existsSync(path.join(sourceDir, 'build.sh'))) {
            outputChannel.appendLine('Using make to build GNU Make...');
            await runCommand(sourceDir, './make', [], outputChannel);
        }

        // Find the compiled make binary
        const makeBinaryPath = path.join(sourceDir, 'make');
        if (!fs.existsSync(makeBinaryPath)) {
            throw new Error('GNU Make compilation failed - binary not found');
        }

        outputChannel.appendLine('GNU Make compiled successfully');
        return makeBinaryPath;

    } catch (error) {
        outputChannel.appendLine(`GNU Make compilation failed: ${error}`);
        throw error;
    }
}

async function runCommand(cwd: string, command: string, args: string[], outputChannel: vscode.OutputChannel | null): Promise<void> {
    return new Promise((resolve, reject) => {
        outputChannel?.appendLine(`Running: ${command} ${args.join(' ')}`);

        const currentProcess = childProcess.spawn(command, args, {
            cwd: cwd,
            shell: true,
            env: { ...process.env }
        });

        currentProcess.stdout.on('data', (data: Buffer) => {
            outputChannel?.append(data.toString());
        });

        currentProcess.stderr.on('data', (data: Buffer) => {
            outputChannel?.append(data.toString());
        });

        currentProcess.on('close', (code: number) => {
            if (code === 0) {
                resolve();
            } else {
                reject(new Error(`Command failed with exit code ${code}: ${command} ${args.join(' ')}`));
            }
        });

        currentProcess.on('error', (error: Error) => {
            outputChannel?.appendLine(`Error running command: ${error.message}`);
            reject(error);
        });
    });
}

function findMakeSourceDirectory(makeDir: string): string | null {
    try {
        const items = fs.readdirSync(makeDir);
        for (const item of items) {
            const itemPath = path.join(makeDir, item);
            const stat = fs.statSync(itemPath);

            if (stat.isDirectory() && item.startsWith('make-')) {
                // Check if it contains configure script
                const configurePath = path.join(itemPath, 'configure');
                if (fs.existsSync(configurePath)) {
                    return itemPath;
                }
            }
        }

        // Also check for any directory that might contain the source
        for (const item of items) {
            const itemPath = path.join(makeDir, item);
            if (fs.statSync(itemPath).isDirectory()) {
                const configurePath = path.join(itemPath, 'configure');
                if (fs.existsSync(configurePath)) {
                    return itemPath;
                }
            }
        }
    } catch (error) {
        console.warn('Error searching for make source directory:', error);
    }

    return null;
}

async function downloadNodeMCUFirmware(targetDir: string): Promise<void> {
    const outputChannel = vscode.window.createOutputChannel('NodeMCU Setup');
    outputChannel.show();

    try {
        // Remove existing directory if it exists
        if (fs.existsSync(targetDir)) {
            outputChannel.appendLine(`Removing existing firmware directory: ${targetDir}`);
            fs.rmSync(targetDir, { recursive: true, force: true });
        }

        // Get latest release info
        outputChannel.appendLine('Cloning nodemcu/nodemcu-firmware repository...');

        // Download source code zip
        await cloneRepository("https://github.com/nodemcu/nodemcu-firmware.git", targetDir);


        outputChannel.appendLine(`Cloned successfully!`);

    } catch (error) {
        outputChannel.appendLine(`Error cloning NodeMCU firmware: ${error}`);
        throw error;
    }
}


async function cloneRepository(url: string, targetDir: string): Promise<void> {
    const outputChannel = vscode.window.createOutputChannel('NodeMCU Setup');
    outputChannel.show();

    try {
        // Remove existing directory if it exists
        if (fs.existsSync(targetDir)) {
            outputChannel.appendLine(`Removing existing directory: ${targetDir}`);
            fs.rmSync(targetDir, { recursive: true, force: true });
        }

        outputChannel.appendLine(`Cloning ${url} to ${targetDir}`);

        const git: SimpleGit = simpleGit();
        await git.clone(url, targetDir, [
            '--branch', 'dev',
            '--single-branch',      // Only clone the dev branch
            '--depth', '1',         // Only get the latest commit
            '--no-tags'            // Don't clone tags
        ]);

        const gitInRepo = simpleGit(targetDir);
        await gitInRepo.submoduleUpdate([
            '--init',              // Initialize submodules
            '--recursive',         // Include nested submodules
            '--depth', '1'         // Shallow clone for submodules too
        ]);


        outputChannel.appendLine('Repository cloned successfully');
    } catch (error) {
        outputChannel.appendLine(`Error cloning repository: ${error}`);
        throw error;
    }
}

async function downloadFile(url: string, destination: string, description: string): Promise<void> {
    const outputChannel = vscode.window.createOutputChannel('Download');
    outputChannel.appendLine(`Downloading ${description} from ${url}`);

    const response = await axios({
        method: 'GET',
        url: url,
        responseType: 'stream',
        timeout: 300000 // 5 minutes
    });

    const totalSize = parseInt(response.headers['content-length'] || '0', 10);
    let downloadedSize = 0;

    const writer = createWriteStream(destination);

    response.data.on('data', (chunk: Buffer) => {
        downloadedSize += chunk.length;
        if (totalSize > 0) {
            const percent = (downloadedSize / totalSize) * 100;
            outputChannel.appendLine(`Downloading ${description}: ${percent.toFixed(1)}%`);
        }
    });

    await pipeline(response.data, writer);
    outputChannel.appendLine(`Downloaded ${description} successfully`);
}

function getPlatformMakeInfo(): PlatformInfo {
    const platform = process.platform;
    const arch = process.arch;

    // Using GNU Make builds from a reliable source
    if (platform === 'win32') {
        return {
            makeUrl: 'https://sinalbr.dl.sourceforge.net/project/gnuwin32/make/3.81/make-3.81-bin.zip',
            makeBinaryName: 'make.exe',
            extractMethod: 'zip',
            needsCompilation: false
        };
    } else {
        return {
            makeUrl: 'https://ftpmirror.gnu.org/make/make-4.4.tar.gz',
            makeBinaryName: 'make',
            extractMethod: 'tar',
            needsCompilation: true
        };
    }

    throw new Error(`Unsupported platform: ${platform} ${arch}`);
}

function findMakeBinary(dir: string, binaryName: string): string | null {
    try {
        const files = fs.readdirSync(dir, { recursive: true });

        for (const file of files) {
            if (typeof file === 'string' && path.basename(file) === binaryName) {
                const fullPath = path.join(dir, file);
                if (fs.statSync(fullPath).isFile()) {
                    return fullPath;
                }
            }
        }

        // Check common subdirectories
        const commonPaths = [
            path.join(dir, 'bin', binaryName),
            path.join(dir, 'usr', 'bin', binaryName),
            path.join(dir, 'binaries', binaryName)
        ];

        for (const commonPath of commonPaths) {
            if (fs.existsSync(commonPath)) {
                return commonPath;
            }
        }

        try {
            childProcess.execSync("make --version");
            return "make";
        } catch (error) {
            console.warn('Error searching for make binary:', error);
        }
    } catch (error) {
        console.warn('Error searching for make binary:', error);
    }

    return null;
}



async function runMake(directory: string, context: vscode.ExtensionContext, targets: string[]): Promise<void> {
    const outputChannel = vscode.window.createOutputChannel('NodeMCU Make');
    outputChannel.show();

    return new Promise((resolve, reject) => {
        const env = { ...process.env };

        // Add make directory to PATH for Windows
        const makeDir = findMakeBinary(getMakePath(context), getPlatformMakeInfo().makeBinaryName) ?? 'make';
        if (process.platform === 'win32') {
            env.PATH = `${makeDir}${path.delimiter}${process.env.PATH}`;
        }

        outputChannel.appendLine(`Running: ${makePath} ${targets.join(' ')}`);

        fs.chmodSync(`${directory}/tools/update_buildinfo.sh`, 0o755);

        const makeProcess = childProcess.spawn(makeDir, targets, {
            cwd: directory,
            env: env,
            shell: process.platform === 'win32'
        });

        makeProcess.stdout.on('data', (data: Buffer) => {
            outputChannel.append(data.toString());
        });

        makeProcess.stderr.on('data', (data: Buffer) => {
            outputChannel.append(data.toString());
        });

        makeProcess.on('close', (code: number) => {
            if (code === 0) {
                outputChannel.appendLine('Make completed successfully');
                resolve();
            } else {
                outputChannel.appendLine(`Make failed with exit code ${code}`);
                reject(new Error(`Make failed with exit code ${code}`));
            }
        });

        makeProcess.on('error', (error: Error) => {
            outputChannel.appendLine(`Error running make: ${error.message}`);
            reject(error);
        });
    });
}

function getFlashTarget(flashSize: string): string | null {
    const flashTargets: { [key: string]: string } = {
        '512k': 'flash512k',
        '1m': 'flash1m-dout',
        '4m': 'flash4m'
    };

    return flashTargets[flashSize] || null;
}

// Add the flashFirmware function
async function flashFirmware(context: vscode.ExtensionContext): Promise<void> {
    const firmwarePath = getFirmwarePath(context);
    const toolsPath = getToolsPath(context);

    // Check if setup has been completed
    if (!fs.existsSync(firmwarePath)) {
        const result = await vscode.window.showErrorMessage(
            'NodeMCU firmware not found. Please run setup first.',
            'Run Setup Now'
        );

        if (result === 'Run Setup Now') {
            await setupEnvironment(context);
        }
        return;
    }

    // Get configuration
    const config = vscode.workspace.getConfiguration('nodemcu');
    const flashSize = config.get<string>('flashSize') || '4m';
    const port = config.get<string>('port') || '';
    const baudRate = config.get<number>('baudRate') || 115200;


    // Determine flash target based on flash size
    const flashTarget = getFlashTarget(flashSize);
    if (!flashTarget) {
        vscode.window.showErrorMessage(`Invalid flash size: ${flashSize}`);
        return;
    }

    await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: "Flashing NodeMCU Firmware",
        cancellable: true
    }, async (progress, token) => {
        token.onCancellationRequested(() => {
            vscode.window.showInformationMessage('Flash operation cancelled');
        });

        // Set environment variables for flashing
        const oldEnv = { ...process.env };
        const env = {
            ...process.env,
            ...(baudRate.toString() ? { ESPTOOL_BAUD: baudRate.toString() } : {}),
            ...(port.toString() ? { ESPTOOL_PORT: port.toString() } : {})
        };
        process.env = env;

        progress.report({ message: `Flashing ${flashSize} firmware ...`, increment: 0 });

        try {
            const workspaceFolders = vscode.workspace.workspaceFolders;
            if (!workspaceFolders || workspaceFolders.length === 0) {
                vscode.window.showErrorMessage('Please open a workspace folder first');
                return;
            }
            const workspacePath = workspaceFolders[0].uri.fsPath;
            fs.copyFileSync(path.join(workspacePath, 'modules', 'user_config.h'), path.join(firmwarePath, 'app', 'include', 'user_config.h'));
            fs.copyFileSync(path.join(workspacePath, 'modules', 'user_modules.h'), path.join(firmwarePath, 'app', 'include', 'user_modules.h'));
            await runMake(firmwarePath, context, ['all']);
            await runMake(firmwarePath, context, [flashTarget]);
            progress.report({ message: 'Flash completed successfully!', increment: 100 });
            vscode.window.showInformationMessage(`Firmware flashed successfully!`);
        } catch (error) {
            progress.report({ message: 'Flash failed!', increment: 100 });
            throw error;
        } finally {
            process.env = oldEnv;
        }
    });
}


// Initialize project function
async function initializeProject(context: vscode.ExtensionContext): Promise<void> {
    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (!workspaceFolders || workspaceFolders.length === 0) {
        vscode.window.showErrorMessage('Please open a workspace folder first');
        return;
    }

    const workspacePath = workspaceFolders[0].uri.fsPath;
    
    // Check if templates already exist
    const existingFiles = PROJECT_TEMPLATES.filter(template => 
        fs.existsSync(path.join(workspacePath, template.target))
    );

    let overwrite : string | undefined;
    if (existingFiles.length > 0) {
        overwrite = await vscode.window.showWarningMessage(
            `Some template files already exist. Overwrite?`,
            { modal: true },
            'Overwrite All', 'Skip Existing', 'Cancel'
        );

        if (overwrite === 'Cancel') {
            return;
        }
    }

    await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: "Initializing NodeMCU Project",
        cancellable: true
    }, async (progress, token) => {
        token.onCancellationRequested(() => {
            vscode.window.showInformationMessage('Project initialization cancelled');
        });

        let createdCount = 0;

        for (const template of PROJECT_TEMPLATES) {
            if (token.isCancellationRequested) { break; }

            const sourcePath = path.join(context.extensionPath, template.source);
            const targetPath = path.join(workspacePath, template.target);

            // Skip if file exists and user chose to skip
            if (fs.existsSync(targetPath) && overwrite !== 'Overwrite All') {
                continue;
            }

            progress.report({
                message: `Creating ${template.target}...`,
                increment: (100 / PROJECT_TEMPLATES.length)
            });

            try {
                // Ensure target directory exists
                const targetDir = path.dirname(targetPath);
                if (!fs.existsSync(targetDir)) {
                    fs.mkdirSync(targetDir, { recursive: true });
                }

                // Copy template file
                if (fs.existsSync(sourcePath)) {
                    fs.copyFileSync(sourcePath, targetPath);
                    createdCount++;
                } else {
                    createdCount++;
                }
            } catch (error) {
                console.error(`Failed to create ${template.target}:`, error);
            }
        }

        progress.report({ message: 'Project initialized successfully!', increment: 100 });
        vscode.window.showInformationMessage(`Created ${createdCount} project files`);
    });
}

function openMonitor(context: vscode.ExtensionContext): Promise<void> {
    return new Promise((resolve, reject) => {
        const terminal = vscode.window.createTerminal('NodeMCU Monitor');
        terminal.show();
        terminal.sendText('nodemcu-uploader terminal');
        resolve();
    });
}

function compileUpload(context: vscode.ExtensionContext): Promise<void> {
    const firmwareDir = getFirmwarePath(context);
    const compilerCommandPath = path.join(firmwareDir, 'luac.cross');

    return new Promise((resolve, reject) => {
        const terminal = vscode.window.activeTerminal;
        if (terminal) {
            terminal.show();
            terminal.sendText(`${compilerCommandPath} -o main.lc *.lua`);
            terminal.sendText('nodemcu-uploader node restart');
            terminal.sendText('nodemcu-uploader upload main.lc init/init.lua:init.lua');
            terminal.sendText('nodemcu-uploader node restart');
        }
        resolve();
    });
}

export function deactivate() { }