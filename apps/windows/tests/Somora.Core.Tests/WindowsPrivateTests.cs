using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using Somora.Core.Platform.Windows;

namespace Somora.Core.Tests;

[SupportedOSPlatform("windows")]
public sealed class WindowsPrivateTests : IDisposable
{
    private readonly TestFolder folder = new();
    private readonly WindowsPrivateStorage storage = new();
    private readonly WindowsKeyProtection protection = new();

    public void Dispose() => folder.Dispose();

    private static List<FileSystemAccessRule> Rules(FileSystemSecurity security) =>
        [.. security.GetAccessRules(includeExplicit: true, includeInherited: true, typeof(SecurityIdentifier)).Cast<FileSystemAccessRule>()];

    /// <summary>One entry, the person with every right.</summary>
    private static void IsForThePersonAlone(FileSystemSecurity security, bool isInherited = false)
    {
        var rule = Assert.Single(Rules(security));
        using var identity = WindowsIdentity.GetCurrent();
        Assert.Equal(identity.User, rule.IdentityReference);
        Assert.Equal(AccessControlType.Allow, rule.AccessControlType);
        Assert.Equal(FileSystemRights.FullControl, rule.FileSystemRights);
        Assert.Equal(isInherited, rule.IsInherited);
        // Protected: a change of the folder above does not reach it.
        Assert.Equal(!isInherited, security.AreAccessRulesProtected);
    }

    [WindowsFact]
    public void Folder()
    {
        var path = folder[@"a\b"];
        storage.MakeFolder(path);
        IsForThePersonAlone(new DirectoryInfo(path).GetAccessControl());
        IsForThePersonAlone(new DirectoryInfo(folder["a"]).GetAccessControl());

        // What others put into it, such as the web view its store, is the person's too.
        var inside = Path.Combine(path, "inside");
        File.WriteAllText(inside, "x");
        IsForThePersonAlone(new FileInfo(inside).GetAccessControl(), isInherited: true);
        Directory.CreateDirectory(Path.Combine(path, "below"));
        IsForThePersonAlone(new DirectoryInfo(Path.Combine(path, "below")).GetAccessControl(), isInherited: true);

        // Again, with something in it.
        storage.MakeFolder(path);
        Assert.Equal("x", File.ReadAllText(inside));
    }

    [WindowsFact]
    public void NewFile()
    {
        // In a folder that gives its files more than that.
        var path = folder["secret"];
        storage.Create(path, "content"u8);
        Assert.Equal("content", File.ReadAllText(path));
        IsForThePersonAlone(new FileInfo(path).GetAccessControl());
        Assert.Throws<IOException>(() => storage.Create(path, "other"u8));
        Assert.Equal("content", File.ReadAllText(path));
    }

    [WindowsFact]
    public void Appended()
    {
        var path = folder["log"];
        storage.Append(path, "one\n"u8);
        storage.Append(path, "two\n"u8);
        // Beside another writer, as two processes would.
        using (var other = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.ReadWrite)) storage.Append(path, "three\n"u8);
        Assert.Equal("one\ntwo\nthree\n", File.ReadAllText(path));
        IsForThePersonAlone(new FileInfo(path).GetAccessControl());
    }

    [WindowsFact]
    public void ProtectedAndBack()
    {
        foreach (var content in new[] { [0], "{\"a\":\"ü\"}"u8.ToArray(), RandomNumberGenerator.GetBytes(100_000) })
        {
            var made = protection.Protect(content);
            Assert.NotEqual(content, made);
            Assert.Equal(content, protection.Unprotect(made));
        }
        Assert.DoesNotContain("abc-123", Encoding.Latin1.GetString(protection.Protect("abc-123"u8.ToArray())));
    }

    [WindowsFact]
    public void Garbage()
    {
        var cut = protection.Protect("content"u8.ToArray());
        var changed = cut.ToArray();
        changed[^1] ^= 1;
        foreach (var bad in new[] { [], "{\"http://somora.example\":\"abc\"}"u8.ToArray(), RandomNumberGenerator.GetBytes(300), cut[..^5], changed })
        {
            Assert.ThrowsAny<CryptographicException>(() => protection.Unprotect(bad));
        }
    }

    /// <summary>All of it together, as the app stores its keys.</summary>
    [WindowsFact]
    public void Keys()
    {
        var path = folder[@"ai.somora.windows\keys.json"];
        var server = new Uri("http://somora.example:18737");
        new KeyFile(path).Set("abc-123_X", server);
        Assert.Equal("abc-123_X", new KeyFile(path).Key(server));
        IsForThePersonAlone(new FileInfo(path).GetAccessControl());
        Assert.DoesNotContain("abc-123_X", Encoding.Latin1.GetString(File.ReadAllBytes(path)));
        // The Mac app's shape inside.
        Assert.Equal("""{"http://somora.example:18737":"abc-123_X"}""", Encoding.UTF8.GetString(protection.Unprotect(File.ReadAllBytes(path))));

        // The second time over the first, with the same rights and nothing left behind.
        new KeyFile(path).Set("other", server);
        Assert.Equal("other", new KeyFile(path).Key(server));
        IsForThePersonAlone(new FileInfo(path).GetAccessControl());
        Assert.Single(Directory.GetFiles(Path.GetDirectoryName(path)!));

        // One that cannot be read counts as empty, and can be replaced.
        File.WriteAllText(path, "garbage");
        Assert.Null(new KeyFile(path).Key(server));
        new KeyFile(path).Set("again", server);
        Assert.Equal("again", new KeyFile(path).Key(server));
    }
}
