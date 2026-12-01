/* Isolated feasibility experiment. Not a trusted-root verifier or product addon. */
#include <node_api.h>
#include <windows.h>
#include <stdlib.h>
#include <stdint.h>
typedef struct { HANDLE h; } Resource;
static const napi_type_tag ROOT_TAG={0x3a59a68541a84001ULL,0xacf47dab35456b01ULL};
static const napi_type_tag PROC_TAG={0x3a59a68541a84002ULL,0xacf47dab35456b02ULL};
static void finish(napi_env e,void *data,void *hint){Resource*r=(Resource*)data;(void)e;(void)hint;if(r){if(r->h!=INVALID_HANDLE_VALUE)CloseHandle(r->h);free(r);}}
static napi_value fail(napi_env e){napi_throw_error(e,NULL,"BRIDGE_UNAVAILABLE");return NULL;}
static Resource* get(napi_env e,napi_value v,const napi_type_tag *tag){bool ok=false;Resource*r=NULL;if(napi_check_object_type_tag(e,v,tag,&ok)!=napi_ok||!ok||napi_unwrap(e,v,(void**)&r)!=napi_ok||!r||r->h==INVALID_HANDLE_VALUE)return NULL;return r;}
static napi_value wrap(napi_env e,Resource*r,const napi_type_tag *tag){napi_value v;if(napi_create_object(e,&v)!=napi_ok){finish(e,r,NULL);return fail(e);}if(napi_wrap(e,v,r,finish,NULL,NULL)!=napi_ok){finish(e,r,NULL);return fail(e);}if(napi_type_tag_object(e,v,tag)!=napi_ok)return fail(e);return v;}
static napi_value pin(napi_env e,napi_callback_info info){
 size_t n=1,len=0;napi_value a[1];wchar_t*p;Resource*r;BY_HANDLE_FILE_INFORMATION f;
 if(napi_get_cb_info(e,info,&n,a,NULL,NULL)!=napi_ok||n!=1||napi_get_value_string_utf16(e,a[0],NULL,0,&len)!=napi_ok||len==0||len>32760)return fail(e);
 p=(wchar_t*)calloc(len+1,sizeof(wchar_t));if(!p)return fail(e);
 if(napi_get_value_string_utf16(e,a[0],(char16_t*)p,len+1,&len)!=napi_ok){free(p);return fail(e);}
 r=(Resource*)calloc(1,sizeof(Resource));if(!r){free(p);return fail(e);}
 r->h=CreateFileW(p,FILE_LIST_DIRECTORY|FILE_READ_ATTRIBUTES|SYNCHRONIZE,FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,NULL,OPEN_EXISTING,FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_REPARSE_POINT,NULL);free(p);
 if(r->h==INVALID_HANDLE_VALUE||!GetFileInformationByHandle(r->h,&f)||(f.dwFileAttributes&FILE_ATTRIBUTE_REPARSE_POINT)||!(f.dwFileAttributes&FILE_ATTRIBUTE_DIRECTORY)){finish(e,r,NULL);return fail(e);}return wrap(e,r,&ROOT_TAG);
}
static napi_value track(napi_env e,napi_callback_info info){size_t n=1;napi_value a[1];uint32_t pid;DWORD state;Resource*r;if(napi_get_cb_info(e,info,&n,a,NULL,NULL)!=napi_ok||n!=1||napi_get_value_uint32(e,a[0],&pid)!=napi_ok||!pid)return fail(e);r=(Resource*)calloc(1,sizeof(Resource));if(!r)return fail(e);r->h=OpenProcess(PROCESS_DUP_HANDLE|PROCESS_QUERY_LIMITED_INFORMATION|SYNCHRONIZE,FALSE,pid);if(!r->h){r->h=INVALID_HANDLE_VALUE;finish(e,r,NULL);return fail(e);}if(!GetExitCodeProcess(r->h,&state)||state!=STILL_ACTIVE){finish(e,r,NULL);return fail(e);}return wrap(e,r,&PROC_TAG);}
static napi_value duplicate(napi_env e,napi_callback_info info){size_t n=2;napi_value a[2],v;Resource*r,*p;HANDLE copy;DWORD state;if(napi_get_cb_info(e,info,&n,a,NULL,NULL)!=napi_ok||n!=2)return fail(e);r=get(e,a[0],&ROOT_TAG);p=get(e,a[1],&PROC_TAG);if(!r||!p||!GetExitCodeProcess(p->h,&state)||state!=STILL_ACTIVE)return fail(e);if(!DuplicateHandle(GetCurrentProcess(),r->h,p->h,&copy,0,FALSE,DUPLICATE_SAME_ACCESS))return fail(e);if(napi_create_bigint_uint64(e,(uint64_t)(uintptr_t)copy,&v)!=napi_ok)return fail(e);return v;}
static napi_value close_resource(napi_env e,napi_callback_info info){size_t n=1;napi_value a[1],v;Resource*r;if(napi_get_cb_info(e,info,&n,a,NULL,NULL)!=napi_ok||n!=1)return fail(e);r=get(e,a[0],&ROOT_TAG);if(!r)r=get(e,a[0],&PROC_TAG);if(!r)return fail(e);CloseHandle(r->h);r->h=INVALID_HANDLE_VALUE;napi_get_undefined(e,&v);return v;}
static napi_value init(napi_env e,napi_value exports){napi_property_descriptor p[]={{"pin",NULL,pin,NULL,NULL,NULL,napi_default,NULL},{"track",NULL,track,NULL,NULL,NULL,napi_default,NULL},{"duplicate",NULL,duplicate,NULL,NULL,NULL,napi_default,NULL},{"close",NULL,close_resource,NULL,NULL,NULL,napi_default,NULL}};napi_define_properties(e,exports,4,p);return exports;}
NAPI_MODULE(NODE_GYP_MODULE_NAME,init)
