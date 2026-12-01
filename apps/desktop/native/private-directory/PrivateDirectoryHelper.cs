// Experimental standalone Windows helper. Not registered or packaged by Cindy.
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

internal static class Native {
  [StructLayout(LayoutKind.Sequential)] internal struct US { internal ushort Length, MaximumLength; internal IntPtr Buffer; }
  [StructLayout(LayoutKind.Sequential)] internal struct OA { internal int Length; internal IntPtr RootDirectory, ObjectName; internal uint Attributes; internal IntPtr SecurityDescriptor, SecurityQualityOfService; }
  [StructLayout(LayoutKind.Sequential)] internal struct IOSB { internal IntPtr Status, Information; }
  [StructLayout(LayoutKind.Sequential)] internal struct FILETIME { internal uint Low, High; }
  [StructLayout(LayoutKind.Sequential)] internal struct INFO { internal uint Attributes; internal FILETIME Creation, Access, Write; internal uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow; }
  [DllImport("ntdll.dll")] internal static extern int NtCreateFile(out SafeFileHandle h,uint access,ref OA attrs,out IOSB io,IntPtr allocation,uint fileAttrs,uint share,uint disposition,uint options,IntPtr ea,uint eaLen);
  [DllImport("ntdll.dll")] internal static extern int NtSetInformationFile(SafeFileHandle h,out IOSB io,IntPtr info,uint length,uint infoClass);
  [DllImport("kernel32.dll",SetLastError=true)] internal static extern bool GetFileInformationByHandle(SafeFileHandle h,out INFO info);
  internal static SafeFileHandle Open(SafeFileHandle root,string name,uint access,uint disposition,uint options) {
    if (name.Length == 0 || name.Length > 32760) throw new IOException("INVALID_NAME");
    IntPtr chars=Marshal.StringToHGlobalUni(name), ptr=IntPtr.Zero;
    try {
      US u=new US { Length=checked((ushort)(name.Length*2)), MaximumLength=checked((ushort)(name.Length*2)), Buffer=chars };
      ptr=Marshal.AllocHGlobal(Marshal.SizeOf(typeof(US))); Marshal.StructureToPtr(u,ptr,false);
      OA a=new OA { Length=Marshal.SizeOf(typeof(OA)), RootDirectory=root==null?IntPtr.Zero:root.DangerousGetHandle(), ObjectName=ptr, Attributes=0x1040 };
      IOSB io; SafeFileHandle h; int status=NtCreateFile(out h,access,ref a,out io,IntPtr.Zero,0x80,7,disposition,options|0x20|0x00200000,IntPtr.Zero,0);
      if (status < 0) { if (h != null) h.Dispose(); throw new IOException("NT_STATUS_"+status.ToString("X8")); }
      return h;
    } finally { if(ptr!=IntPtr.Zero) Marshal.FreeHGlobal(ptr); Marshal.FreeHGlobal(chars); }
  }
  internal static INFO Identity(SafeFileHandle h) { INFO info; if(!GetFileInformationByHandle(h,out info)) throw new IOException("IDENTITY_UNAVAILABLE"); return info; }
}
internal sealed class CleanupUncertainException : IOException { }
internal sealed class PinnedDirectory : IDisposable {
  const int Limit=4*1024*1024;
  SafeFileHandle root;
  internal PinnedDirectory(string path) {
    if (!Regex.IsMatch(path,@"^[A-Za-z]:\\") || path.IndexOf('\0')>=0) throw new IOException("ABSOLUTE_LOCAL_PATH_REQUIRED");
    root=Native.Open(null,@"\??\"+path,0x00100081,1,0x1);
    try { Native.INFO i=Native.Identity(root); if((i.Attributes & 0x410)!=0x10 || i.IndexHigh==0 && i.IndexLow==0) throw new IOException("UNTRUSTED_ROOT"); }
    catch { root.Dispose(); root=null; throw; }
  }
  static void Name(string name) {
    if (name.Length<1 || name.Length>128 || !Regex.IsMatch(name,@"^[A-Za-z0-9_-][A-Za-z0-9._-]*$") || name.EndsWith(".") || name=="." || name=="..") throw new IOException("INVALID_COMPONENT");
    string stem=name.Split('.')[0].ToUpperInvariant(); if(Regex.IsMatch(stem,@"^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$")) throw new IOException("INVALID_COMPONENT");
  }
  void Current(){if(root==null || root.IsClosed || root.IsInvalid) throw new IOException("CLOSED");}
  internal byte[] Read(string name) {
    Current(); Name(name);
    using (SafeFileHandle h=Native.Open(root,name,0x00120089,1,0x40)) {
      Native.INFO i=Native.Identity(h); if((i.Attributes & 0x410)!=0 || i.Links!=1 || i.SizeHigh!=0 || i.SizeLow>Limit) throw new IOException("INVALID_FILE");
      using(FileStream f=new FileStream(h,FileAccess.Read)) using(MemoryStream m=new MemoryStream()) { byte[] b=new byte[8192]; int n; while((n=f.Read(b,0,b.Length))!=0){if(m.Length+n>Limit) throw new IOException("TOO_LARGE"); m.Write(b,0,n);} return m.ToArray(); }
    }
  }
  internal void Create(string name,byte[] data) { CreateWithWriter(name,data,(f,bytes)=>{f.Write(bytes,0,bytes.Length);f.Flush(true);}); }
  internal void CreateWithWriter(string name,byte[] data,Action<FileStream,byte[]> writer) {
    Current(); Name(name); if(data.Length>Limit) throw new IOException("TOO_LARGE");
    using(SafeFileHandle h=Native.Open(root,name,0x00130116,2,0x40)) {
      FileStream f;
      try { f=new FileStream(h,FileAccess.Write); } catch { try { MarkDelete(h); } catch { throw new CleanupUncertainException(); } throw; }
      using(f) { try { writer(f,data); } catch { try { MarkDelete(h); } catch { throw new CleanupUncertainException(); } throw; } }
    }
  }
  static void MarkDelete(SafeFileHandle h) {
    IntPtr b=Marshal.AllocHGlobal(1); try { Marshal.WriteByte(b,1); Native.IOSB io; int status=Native.NtSetInformationFile(h,out io,b,1,13); if(status<0) throw new IOException("DELETE_UNAVAILABLE"); } finally { Marshal.FreeHGlobal(b); }
  }
  SafeFileHandle MutationFile(string name) {
    Current(); Name(name); SafeFileHandle h=Native.Open(root,name,0x00110080,1,0x40);
    try { Native.INFO i=Native.Identity(h); if((i.Attributes & 0x410)!=0 || i.Links!=1) throw new IOException("INVALID_FILE"); return h; }
    catch { h.Dispose(); throw; }
  }
  internal void Rename(string source,string target) {
    Name(target); using(SafeFileHandle h=MutationFile(source)) {
      byte[] n=Encoding.Unicode.GetBytes(target); int offset=IntPtr.Size==8?20:12; IntPtr b=Marshal.AllocHGlobal(offset+n.Length);
      try { for(int i=0;i<offset+n.Length;i++) Marshal.WriteByte(b,i,0); Marshal.WriteIntPtr(b,IntPtr.Size==8?8:4,root.DangerousGetHandle()); Marshal.WriteInt32(b,IntPtr.Size==8?16:8,n.Length); Marshal.Copy(n,0,IntPtr.Add(b,offset),n.Length); Native.IOSB io; int status=Native.NtSetInformationFile(h,out io,b,(uint)(offset+n.Length),10); if(status<0) throw new IOException("NT_STATUS_"+status.ToString("X8")); }
      finally { Marshal.FreeHGlobal(b); }
    }
  }
  internal void Remove(string name) {
    using(SafeFileHandle h=MutationFile(name)) { IntPtr b=Marshal.AllocHGlobal(1); try { Marshal.WriteByte(b,1); Native.IOSB io; int status=Native.NtSetInformationFile(h,out io,b,1,13); if(status<0) throw new IOException("NT_STATUS_"+status.ToString("X8")); } finally { Marshal.FreeHGlobal(b); } }
  }
  public void Dispose(){ if(root!=null){root.Dispose();root=null;} }
}
internal static class Program {
  const int MaxLine=5592600;
  static string BoundedLine(Stream input) {
    StringBuilder b=new StringBuilder(); int c;
    while((c=input.ReadByte())!=-1){ if(c=='\n') return b.ToString().TrimEnd('\r'); if(b.Length>=MaxLine || c>127) throw new IOException("INVALID_INPUT_BYTES"); b.Append((char)c); }
    if(b.Length!=0) throw new IOException("INCOMPLETE_INPUT"); return null;
  }
  static int Main(string[] args) {
    if(args.Length!=1){Console.Error.WriteLine("INVALID_ARGUMENTS");return 2;}
    try { using(PinnedDirectory d=new PinnedDirectory(args[0])) {
      Console.WriteLine("READY"); string line; Stream input=new BufferedStream(Console.OpenStandardInput(),8192);
      while((line=BoundedLine(input))!=null) {
        try {
          string[] x=line.Split(' ');
          if(x.Length==1 && x[0]=="CLOSE"){Console.WriteLine("CLOSED");return 0;}
          if(x.Length==2 && x[0]=="READ"){Console.WriteLine("DATA "+Convert.ToBase64String(d.Read(x[1])));continue;}
          if(x.Length==3 && x[0]=="CREATE" && x[2].Length<=5592408){d.Create(x[1],Convert.FromBase64String(x[2]));Console.WriteLine("CREATED");continue;}
          if(x.Length==3 && x[0]=="RENAME"){d.Rename(x[1],x[2]);Console.WriteLine("RENAMED");continue;}
          if(x.Length==2 && x[0]=="REMOVE"){d.Remove(x[1]);Console.WriteLine("REMOVED");continue;}
          throw new IOException("UNSUPPORTED");
        } catch(CleanupUncertainException) { throw; } catch { Console.WriteLine("ERROR"); }
      }
    } return 0; } catch { Console.Error.WriteLine("UNAVAILABLE");return 1; }
  }
}
