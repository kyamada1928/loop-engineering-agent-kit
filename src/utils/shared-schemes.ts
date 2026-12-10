import fs from "node:fs/promises";
import path from "node:path";

export interface SharedSchemeScanResult {
  sharedSchemes: string[];
  /** True when at least one shared .xcscheme exists for the selected container. */
  hasSharedScheme: boolean;
}

/**
 * List shared schemes from xcshareddata/xcschemes (filesystem only).
 * Does not invent or create schemes. Ignores xcuserdata.
 */
export async function listSharedSchemes(
  rootDir: string,
  relativeProjectOrWorkspace: string,
): Promise<SharedSchemeScanResult> {
  const schemesDir = path.join(
    rootDir,
    relativeProjectOrWorkspace,
    "xcshareddata",
    "xcschemes",
  );

  try {
    const entries = await fs.readdir(schemesDir, { withFileTypes: true });
    const sharedSchemes = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".xcscheme"))
      .map((entry) => entry.name.replace(/\.xcscheme$/u, ""))
      .sort();
    return {
      sharedSchemes,
      hasSharedScheme: sharedSchemes.length > 0,
    };
  } catch {
    return { sharedSchemes: [], hasSharedScheme: false };
  }
}

/**
 * Safely check whether a shared scheme XML declares a TestAction with Testables.
 * Returns false when the file is missing or the structure is unclear.
 */
export async function sharedSchemeHasTestAction(
  rootDir: string,
  relativeProjectOrWorkspace: string,
  schemeName: string,
): Promise<boolean> {
  const schemePath = path.join(
    rootDir,
    relativeProjectOrWorkspace,
    "xcshareddata",
    "xcschemes",
    `${schemeName}.xcscheme`,
  );

  let source: string;
  try {
    source = await fs.readFile(schemePath, "utf8");
  } catch {
    return false;
  }

  // Require an explicit TestAction that references at least one TestableReference.
  const testActionMatch = source.match(/<TestAction[\s\S]*?<\/TestAction>/i);
  if (!testActionMatch) {
    return false;
  }
  return /<TestableReference\b/i.test(testActionMatch[0]);
}

/**
 * Detect Xcode native test / UI-test product types in project.pbxproj.
 * Does not treat target names containing "Tests" alone as evidence.
 */
export async function pbxprojHasTestTargets(
  rootDir: string,
  relativeXcodeproj: string,
): Promise<boolean> {
  const pbxprojPath = path.join(rootDir, relativeXcodeproj, "project.pbxproj");
  let source: string;
  try {
    source = await fs.readFile(pbxprojPath, "utf8");
  } catch {
    return false;
  }

  return (
    /productType\s*=\s*"com\.apple\.product-type\.bundle\.unit-test"/u.test(source) ||
    /productType\s*=\s*"com\.apple\.product-type\.bundle\.ui-testing"/u.test(source)
  );
}
