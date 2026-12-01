// Isolated test harness only. Not an authorization or product integration.
using System;
using System.IO;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32.SafeHandles;

internal static class InheritedHandleExperiment {
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool DuplicateHandle(IntPtr src,SafeFileHandle h,IntPtr dst,out IntPtr copy,uint access,bool inherit,uint options);
  static bool Same(Native.INFO a,Native.INFO b) { return a.Volume==b.Volume && a.IndexHigh==b.IndexHigh && a.IndexLow==b.IndexLow; }
  static SafeFileHandle OpenRoot(string path) { return Native.Open(null,@"\??\"+path,0x00100081,1,1); }
  static void Send(Process p,string value) { var b=System.Text.Encoding.ASCII.GetBytes(value+"\n"); p.StandardInput.BaseStream.Write(b,0,b.Length); p.StandardInput.BaseStream.Flush(); }
  static readonly StreamReader input=new StreamReader(Console.OpenStandardInput(),new System.Text.UTF8Encoding(false,true),true);
  static string Receive() { return input.ReadLine(); }
  static int Worker() {
    long raw=long.Parse(Receive());
    using(var root=new SafeFileHandle(new IntPtr(raw),true)) {
      var id=Native.Identity(root); if((id.Attributes & 0x410)!=0x10) return 2;
      if(Receive()!="BIND fixture-owner 1") return 5;
      bool revoked=false; Console.WriteLine("READY");
      string next;
      while((next=Receive())!=null) {
        if(next=="CLOSE") return 0;
        if(next=="REVOKE fixture-owner 1") { revoked=true; Console.WriteLine("REVOKED"); continue; }
        if(next=="WRITE fixture-owner 1" && !revoked) {
          using(var h=Native.Open(root,"bound.txt",0x00120116,2,0x40)) using(var f=new FileStream(h,FileAccess.Write)) { f.WriteByte(42); f.Flush(true); }
          Console.WriteLine("SAVED"); continue;
        }
        Console.WriteLine("DENIED");
      }
    }
    return 0;
  }
  static int Owner(string path) {
    using(var root=OpenRoot(path)) {
      var start=new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName,"worker"); start.UseShellExecute=false; start.RedirectStandardInput=true; start.RedirectStandardOutput=true; start.CreateNoWindow=true;
      using(var child=Process.Start(start)) { IntPtr transferred; if(!DuplicateHandle(GetCurrentProcess(),root,child.Handle,out transferred,0,false,2)) return 31; Send(child,transferred.ToInt64().ToString()); Send(child,"BIND fixture-owner 1"); if(child.StandardOutput.ReadLine()!="READY") return 32; Console.WriteLine(child.Id); Console.Out.Flush(); Thread.Sleep(30000); }
    }
    return 0;
  }
  static int Main(string[] args) {
    if(args.Length==1 && args[0]=="worker") return Worker();
    if(args.Length==2 && args[0]=="owner") return Owner(args[1]);
    if(args.Length!=2) return 10;
    string original=args[0], other=args[1], moved=original+"-moved";
    using(var expected=OpenRoot(original)) {
      var before=Native.Identity(expected);
      // Test runner performs replacement through separate process, not through this helper.
      var replace=new ProcessStartInfo("cmd.exe", "/c move \""+original+"\" \""+moved+"\" >nul && mklink /J \""+original+"\" \""+other+"\" >nul");
      replace.UseShellExecute=false; replace.CreateNoWindow=true;
      using(var p=Process.Start(replace)) { p.WaitForExit(); if(p.ExitCode!=0) return 11; }
      bool rejected=false;
      try { using(var reopened=OpenRoot(original)) { rejected=!Same(before,Native.Identity(reopened)); } } catch(IOException) { rejected=true; }
      if(!rejected) return 12;
      var start=new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName,"worker");
      start.UseShellExecute=false; start.RedirectStandardInput=true; start.RedirectStandardOutput=true; start.CreateNoWindow=true;
      using(var child=Process.Start(start)) {
        IntPtr transferred;
        if(!DuplicateHandle(GetCurrentProcess(),expected,child.Handle,out transferred,0,false,2)) return 13;
        Send(child,transferred.ToInt64().ToString()); Send(child,"BIND fixture-owner 1"); if(child.StandardOutput.ReadLine()!="READY") return 14;
        object fence=new object(); bool revoked=false, writeStarted=false, revocationReturned=false;
        var entered=new ManualResetEvent(false); var allow=new ManualResetEvent(false);
        var writer=new Thread(()=>{ lock(fence) { if(revoked) return; writeStarted=true; entered.Set(); allow.WaitOne(); Send(child,"WRITE fixture-owner 1"); if(child.StandardOutput.ReadLine()!="SAVED") throw new Exception("worker write failed"); } });
        writer.Start(); if(!entered.WaitOne(5000)) return 15;
        var attempted=new ManualResetEvent(false);
        var revoker=new Thread(()=>{ attempted.Set(); lock(fence) { revoked=true; revocationReturned=true; } }); revoker.Start();
        if(!attempted.WaitOne(5000) || revocationReturned || !writeStarted) return 16;
        allow.Set(); if(!writer.Join(5000) || !revoker.Join(5000) || !revoked) return 17;
        Send(child,"REVOKE fixture-owner 1"); if(child.StandardOutput.ReadLine()!="REVOKED") return 18;
        Send(child,"WRITE fixture-owner 1"); if(child.StandardOutput.ReadLine()!="DENIED") return 23;
        Send(child,"WRITE fixture-owner 2"); if(child.StandardOutput.ReadLine()!="DENIED") return 24;
        Send(child,"WRITE other-owner 1"); if(child.StandardOutput.ReadLine()!="DENIED") return 25;
        Send(child,"CLOSE"); if(!child.WaitForExit(5000) || child.ExitCode!=0) return 19;
      }
      if(!File.Exists(Path.Combine(moved,"bound.txt")) || File.Exists(Path.Combine(other,"bound.txt"))) return 20;
    }
    var ownerStart=new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName,"owner \""+other+"\""); ownerStart.UseShellExecute=false; ownerStart.RedirectStandardOutput=true; ownerStart.CreateNoWindow=true;
    using(var owner=Process.Start(ownerStart)) {
      string ready=owner.StandardOutput.ReadLine(); int pid; if(ready==null || !int.TryParse(ready,out pid)) return 21;
      using(var worker=Process.GetProcessById(pid)) { owner.Kill(); if(!owner.WaitForExit(5000) || !worker.WaitForExit(5000)) return 22; }
    }
    Console.WriteLine("identity_replacement_rejected=true duplicated_handle=true pinned_write=true revoke_handshake=true child_rejects_revoked_owner_epoch=true owner_exit_closes_worker=true"); return 0;
  }
}
