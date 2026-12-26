/* One password check for the calling desktop user. Never install setuid. */
#define _DEFAULT_SOURCE
#include <pwd.h>
#include <security/pam_appl.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

struct password {
    char text[PAM_MAX_RESP_SIZE + 1];
    bool used;
};

static int converse(int count, const struct pam_message **messages,
                    struct pam_response **reply, void *data)
{
    struct password *password = data;
    int prompt = -1;
    if (count < 1 || count > PAM_MAX_NUM_MSG)
        return PAM_CONV_ERR;
    for (int i = 0; i < count; ++i) {
        int style = messages[i]->msg_style;
        if (style == PAM_TEXT_INFO || style == PAM_ERROR_MSG)
            continue;
        if (style != PAM_PROMPT_ECHO_OFF || password->used || prompt != -1)
            return PAM_CONV_ERR;
        prompt = i;
    }
    struct pam_response *answers = calloc(count, sizeof(*answers));
    if (!answers)
        return PAM_BUF_ERR;
    if (prompt != -1) {
        answers[prompt].resp = strdup(password->text);
        if (!answers[prompt].resp) {
            free(answers);
            return PAM_BUF_ERR;
        }
        password->used = true;
    }
    *reply = answers;
    return PAM_SUCCESS;
}

int main(void)
{
    uid_t uid = getuid();
    if (!uid || uid != geteuid())
        return 1;
    struct passwd *owner = getpwuid(uid);
    if (!owner || !owner->pw_name[0])
        return 1;
    char *name = strdup(owner->pw_name); /* PAM can call getpwuid again. */
    if (!name)
        return 1;

    struct password password = {0};
    size_t n = fread(password.text, 1, sizeof(password.text), stdin);
    if (ferror(stdin) || !n || n == sizeof(password.text) || memchr(password.text, 0, n))
        return 1;

    struct pam_conv conv = {converse, &password};
    pam_handle_t *handle = NULL;
    int flags = PAM_SILENT | PAM_DISALLOW_NULL_AUTHTOK;
    if (pam_start("xshare", name, &conv, &handle) != PAM_SUCCESS)
        return 1;
    int status = pam_authenticate(handle, flags);
    explicit_bzero(password.text, sizeof(password.text));
    if (status == PAM_SUCCESS && !password.used)
        status = PAM_AUTH_ERR;
    if (status == PAM_SUCCESS)
        status = pam_acct_mgmt(handle, flags);
    const void *user = NULL;
    if (status == PAM_SUCCESS &&
        (pam_get_item(handle, PAM_USER, &user) != PAM_SUCCESS || !user || strcmp(name, user)))
        status = PAM_AUTH_ERR;
    free(name);
    if (pam_end(handle, status) != PAM_SUCCESS || status != PAM_SUCCESS)
        return 1;
    puts("OK");
    return 0;
}
