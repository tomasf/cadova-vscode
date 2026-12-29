import * as path from "node:path";
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SwiftModelScanner } from "./SwiftModelScanner";

interface PackageDescription {
    products: { name: string; type: Record<string, unknown>; targets: string[] }[];
    targets: { name: string; path: string; type: string }[];
}

type Product = PackageDescription["products"][number];
type Target = PackageDescription["targets"][number];

/** A Swift package on disk, and the executables Cadova models are built by. */
export class SwiftPackage {
    // Descriptions are slow to get, so they're kept until the manifest changes
    private static descriptions = new Map<string, Promise<PackageDescription>>();

    private constructor(readonly root: string) {}

    /** The innermost package that contains the file, if any. */
    static async containing(filePath: string): Promise<SwiftPackage | undefined> {
        let directory = path.dirname(filePath);
        while (true) {
            try {
                await fs.access(path.join(directory, "Package.swift"));
                return new SwiftPackage(directory);
            } catch {
                const parent = path.dirname(directory);
                if (parent === directory) return undefined;
                directory = parent;
            }
        }
    }

    contains(filePath: string): boolean {
        const relative = path.relative(this.root, filePath);
        return !relative.startsWith("..") && !path.isAbsolute(relative);
    }

    /**
     * The name a model's `--model` filter knows it by, from where its file was written: its path under
     * the package's `Models` directory, without the extension. Undefined for a file somewhere else.
     */
    filterName(modelFilePath: string): string | undefined {
        const relative = path.relative(path.join(this.root, "Models"), modelFilePath);
        if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
        return relative.slice(0, relative.length - path.extname(relative).length).split(path.sep).join("/");
    }

    static forgetDescription(root: string) {
        SwiftPackage.descriptions.delete(root);
    }

    /**
     * The executable product that builds the file: the one its target belongs to, or the package's only
     * executable if the file isn't in an executable target. If there are several, it's the only one that
     * declares the model the file was written for.
     */
    async executableProduct(filePath: string, swiftPath: string): Promise<string> {
        const description = await this.description(swiftPath);
        const executables = description.products.filter((product) => "executable" in product.type);
        const target = this.targetContaining(filePath, description.targets);
        const modelName = this.filterName(filePath);
        const product = await this.findExecutableModel(executables, description.targets, target, modelName);
        if (!product) {
            throw new Error(executables.length === 0
                ? "The package has no executable product to generate models with."
                : `Couldn't tell which executable generates ${path.basename(filePath)}.`);
        }
        return product.name;
    }

    /** Whether the Swift file is in an executable target that declares the model the other file was written for. */
    async isInExecutableDeclaring(modelFilePath: string, swiftFilePath: string, swiftPath: string): Promise<boolean> {
        const { targets } = await this.description(swiftPath);
        const target = this.targetContaining(swiftFilePath, targets);
        const modelName = this.filterName(modelFilePath);
        if (target?.type !== "executable" || !modelName) return false;
        return this.declaresModel(target, modelName);
    }

    private targetContaining(filePath: string, targets: Target[]): Target | undefined {
        return targets.find((target) => {
            const relative = path.relative(path.join(this.root, target.path), filePath);
            return !relative.startsWith("..") && !path.isAbsolute(relative);
        });
    }

    private async findExecutableModel(
        executables: Product[], targets: Target[], fileTarget: Target | undefined, modelName: string | undefined,
    ): Promise<Product | undefined> {
        const owner = executables.find((product) => fileTarget && product.targets.includes(fileTarget.name));
        if (owner) return owner;
        // A file outside every target, such as a model file, is built by the package's only executable
        if (executables.length === 1) return executables[0];
        return modelName ? this.soleModelExecutable(executables, targets, modelName) : undefined;
    }

    /** The executable whose sources declare the model, when no other executable or library declares it too. */
    private async soleModelExecutable(
        executables: Product[], targets: Target[], modelName: string,
    ): Promise<Product | undefined> {
        const candidates = targets.filter((target) => target.type === "executable" || target.type === "library");
        const declaresModel = await Promise.all(candidates.map((target) => this.declaresModel(target, modelName)));
        const modelTargets = candidates.filter((_, index) => declaresModel[index]);
        if (modelTargets.length !== 1) return undefined;
        return executables.find((product) => product.targets.includes(modelTargets[0].name));
    }

    private async declaresModel(target: Target, modelName: string): Promise<boolean> {
        const files = await swiftFilePaths(path.join(this.root, target.path));
        const sources = await Promise.all(files.map((file) => fs.readFile(file, "utf8")));
        return sources.some((source) => sourceDeclaresModel(source, modelName));
    }

    private description(swiftPath: string): Promise<PackageDescription> {
        let description = SwiftPackage.descriptions.get(this.root);
        if (!description) {
            description = promisify(execFile)(swiftPath, ["package", "describe", "--type", "json"], {
                cwd: this.root, maxBuffer: 64 * 1024 * 1024,
            }).then(({ stdout }) => JSON.parse(stdout.slice(stdout.indexOf("{"))) as PackageDescription);
            description.catch(() => SwiftPackage.descriptions.delete(this.root));
            SwiftPackage.descriptions.set(this.root, description);
        }
        return description;
    }
}

/** The Swift files in the directory and its subdirectories. */
async function swiftFilePaths(directory: string): Promise<string[]> {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const paths = await Promise.all(entries.map(async (entry) => {
        const entryPath = path.join(directory, entry.name);
        if (entry.isDirectory()) return swiftFilePaths(entryPath);
        if (isSwiftFile(entry)) return [entryPath];
        return [];
    }));
    return paths.flat();
}

function isSwiftFile(entry: Dirent): boolean {
    return entry.isFile() && entry.name.endsWith(".swift");
}

function sourceDeclaresModel(source: string, modelName: string): boolean {
    const importsCadova = /^\s*(@[\w()]+\s+)*import\s+Cadova\b/m.test(source);
    return importsCadova && SwiftModelScanner.scan(source).some(({ filterName }) => filterName === modelName);
}
