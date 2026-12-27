import "dotenv/config";
import { verifyCompilerSetup, runCompiledCode } from "../server/compiler.js";

const samples = {
  python: 'print(input())',
  java: 'public class Main { public static void main(String[] args) { System.out.println(new java.util.Scanner(System.in).nextLine()); } }',
  cpp: '#include <iostream>\n#include <string>\nint main(){std::string s; std::getline(std::cin, s); std::cout << s;}',
};

try {
  const { provider } = await verifyCompilerSetup();
  console.log(provider + " runtimes available. Checking stdin and stdout with three executions.");
  for (const [language, code] of Object.entries(samples)) {
    const result = await runCompiledCode({ language, code, stdin: "ready\n" });
    if (result.errorType || result.code !== 0 || result.stdout.trim() !== "ready") {
      throw new Error(language + " smoke test failed.");
    }
    console.log(language + " passed");
  }
} catch (error) {
  console.error(error.diagnostic || error.message);
  if (error.retryAfterSeconds) console.error("Retry after " + error.retryAfterSeconds + " seconds.");
  process.exitCode = 1;
}
