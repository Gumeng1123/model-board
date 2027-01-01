using System;
using System.Security.Cryptography;
using System.Text;

public static class DpapiHelper {
    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("ModelBoard.SecureStore.v2");
    public static int Main(string[] args) {
        string mode = args.Length > 0 ? args[0] : "";
        string input = Console.In.ReadToEnd().Trim();
        try {
            byte[] raw = Convert.FromBase64String(input);
            byte[] result;
            if (mode == "protect") {
                result = ProtectedData.Protect(raw, Entropy, DataProtectionScope.CurrentUser);
            } else if (mode == "unprotect") {
                result = ProtectedData.Unprotect(raw, Entropy, DataProtectionScope.CurrentUser);
            } else {
                Console.Error.Write("unknown mode");
                return 2;
            }
            Console.Out.Write(Convert.ToBase64String(result));
            return 0;
        } catch (Exception ex) {
            Console.Error.Write(ex.GetType().Name + ": " + ex.Message);
            return 3;
        }
    }
}
