import "dotenv/config";
import { verifyCompilerSetup, runCompiledCode } from "../server/compiler.js";

const samples = {
  python: 'print("ready")',
  java: 'class Main { public static void main(String[] args) { System.out.println("ready"); } }',
  cpp: '#include <iostream>\nint main(){std::cout << "ready";}',
};

try {
  await verifyCompilerSetup();
  for (const [language, code] of Object.entries(samples)) {
    const result = await runCompiledCode({ language, code });
    if (result.errorType || result.stdout.trim() !== "ready") {
      throw new Error(language + " smoke test failed.");
    }
    console.log(language + " passed");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
