/* Isolated feasibility experiment. Not a trusted-root verifier or product addon. */
#include <node_api.h>
#include <windows.h>
#include <stdlib.h>
typedef struct { HANDLE h; } Root;
static void finish(napi_env e, void *data, void *hint) { Root *r=(Root *)data; (void)e;(void)hint; if(r){if(r->h!=INVALID_HANDLE_VALUE) CloseHandle(r->h);free(r);} }
static napi_value fail(napi_env e) { napi_throw_error(e,NULL,"BRIDGE_UNAVAILABLE"); return NULL; }
static napi_value pin(napi_env e,napi_callback_info info) {
 size_t n=1,len=0; napi_value a[1],v; wchar_t *p; Root *r; BY_HANDLE_FILE_INFORMATION f;
 if(napi_get_cb_info(e,info,&n,a,NULL,NULL)!=napi_ok||n!=1||napi_get_value_string_utf16(e,a[0],NULL,0,&len)!=napi_ok||len==0||len>32760) return fail(e);
 p=(wchar_t *)calloc(len+1,sizeof(wchar_t)); if(!p)return fail(e);
 if(napi_get_value_string_utf16(e,a[0],(char16_t*)p,len+1,&len)!=napi_ok){free(p);return fail(e);}
 r=(Root*)calloc(1,sizeof(Root)); if(!r){free(p);return fail(e);}
 r->h=CreateFileW(p,FILE_LIST_DIRECTORY|FILE_READ_ATTRIBUTES|SYNCHRONIZE,FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,NULL,OPEN_EXISTING,FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_REPARSE_POINT,NULL);free(p);
 if(r->h==INVALID_HANDLE_VALUE||!GetFileInformationByHandle(r->h,&f)||(f.dwFileAttributes&FILE_ATTRIBUTE_REPARSE_POINT)||!(f.dwFileAttributes&FILE_ATTRIBUTE_DIRECTORY)){finish(e,r,NULL);return fail(e);}
 if(napi_create_external(e,r,finish,NULL,&v)!=napi_ok){finish(e,r,NULL);return fail(e);}return v;
}
static napi_value duplicate(napi_env e,napi_callback_info info) {
 size_t n=2; napi_value a[2],v; Root *r; uint32_t pid; HANDLE process,copy;
 if(napi_get_cb_info(e,info,&n,a,NULL,NULL)!=napi_ok||n!=2||napi_get_value_external(e,a[0],(void**)&r)!=napi_ok||!r||r->h==INVALID_HANDLE_VALUE||napi_get_value_uint32(e,a[1],&pid)!=napi_ok||!pid)return fail(e);
 process=OpenProcess(PROCESS_DUP_HANDLE,FALSE,pid); if(!process)return fail(e);
 if(!DuplicateHandle(GetCurrentProcess(),r->h,process,&copy,0,FALSE,DUPLICATE_SAME_ACCESS)){CloseHandle(process);return fail(e);}CloseHandle(process);
 if(napi_create_bigint_uint64(e,(uint64_t)(uintptr_t)copy,&v)!=napi_ok)return fail(e);return v;
}
static napi_value close_root(napi_env e,napi_callback_info info){size_t n=1;napi_value a[1],v;Root*r;if(napi_get_cb_info(e,info,&n,a,NULL,NULL)!=napi_ok||n!=1||napi_get_value_external(e,a[0],(void**)&r)!=napi_ok||!r)return fail(e);if(r->h!=INVALID_HANDLE_VALUE){CloseHandle(r->h);r->h=INVALID_HANDLE_VALUE;}napi_get_undefined(e,&v);return v;}
static napi_value init(napi_env e,napi_value exports){napi_property_descriptor p[]={{"pin",NULL,pin,NULL,NULL,NULL,napi_default,NULL},{"duplicate",NULL,duplicate,NULL,NULL,NULL,napi_default,NULL},{"close",NULL,close_root,NULL,NULL,NULL,napi_default,NULL}};napi_define_properties(e,exports,3,p);return exports;}
NAPI_MODULE(NODE_GYP_MODULE_NAME,init)
